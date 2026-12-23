"""
MediCareAI Isolated Local Speech Worker (Loopback-Only 127.0.0.1).

Provides local-first:
- Silero VAD (ONNX CPU, <1 ms/frame) for speech onset/silence gating
- Faster-Whisper large-v3-turbo (CUDA int8_float16 on RTX A3000, CPU int8 fallback)
- SILMA TTS (Apache-2.0 F5-TTS Arabic/English female reference) when installed
- Bounded RAM-only static phrase audio cache (zero disk recordings, zero transcript logs)
"""
from __future__ import annotations

import io
import os
import sys
import threading
import time
import wave
from collections import OrderedDict
from pathlib import Path
from typing import Optional

# Ensure Windows finds pip-installed CUDA 12 cuBLAS / cuDNN 9 DLLs before importing CTranslate2/Torch.
def _register_windows_cuda_dlls() -> None:
    if os.name != "nt":
        return
    dll_dirs = []
    # Prefer PyTorch's coherent bundled CUDA/cuDNN DLL directory first when PyTorch is installed
    # so CTranslate2 and PyTorch never mix mismatched cuDNN sub-DLLs (Error 127 cudnnGetLibConfig).
    torch_lib = Path(sys.prefix) / "Lib" / "site-packages" / "torch" / "lib"
    if torch_lib.is_dir():
        dll_dirs.append(str(torch_lib))
    for mod_name in ("nvidia.cublas.lib", "nvidia.cudnn.lib", "nvidia.cuda_runtime.lib"):
        try:
            mod = __import__(mod_name, fromlist=["__file__"])
            if getattr(mod, "__file__", None):
                dll_dirs.append(os.path.dirname(mod.__file__))
            elif getattr(mod, "__path__", None):
                dll_dirs.extend(list(mod.__path__))
        except Exception:
            pass
    # Also scan venv site-packages\nvidia\*\bin
    venv_nvidia = Path(sys.prefix) / "Lib" / "site-packages" / "nvidia"
    if venv_nvidia.is_dir():
        for bin_dir in venv_nvidia.glob("*/bin"):
            dll_dirs.append(str(bin_dir))
    seen = set()
    # Add in reverse order to PATH so torch\lib stays highest priority when present.
    ordered = []
    for d in dll_dirs:
        if d and d not in seen and os.path.isdir(d):
            seen.add(d)
            ordered.append(d)
    if ordered:
        os.environ["PATH"] = ";".join(ordered) + ";" + os.environ.get("PATH", "")
        if hasattr(os, "add_dll_directory"):
            for d in reversed(ordered):
                try:
                    os.add_dll_directory(d)
                except Exception:
                    pass
    # When PyTorch is installed, import it before CTranslate2 so its coherent CUDA/cuDNN set loads first.
    if torch_lib.is_dir():
        try:
            import torch  # type: ignore  # noqa: F401
        except Exception:
            pass


_register_windows_cuda_dlls()

import numpy as np
import uvicorn
from fastapi import FastAPI, HTTPException, Query, Request, Response
from pydantic import BaseModel

SAMPLE_RATE = 16000
MAX_PCM_BYTES = SAMPLE_RATE * 2 * 30  # 30 seconds of 16kHz 16-bit mono PCM
MAX_TTS_CHARS = 700
STATIC_CACHE_MAX_ITEMS = 32

# Known Whisper silence hallucination phrases in Arabic/English (discarded safely).
HALLUCINATION_PHRASES = {
    "اشتركوا في القناة",
    "اشترك في القناة",
    "ترجمة نانسي قنقر",
    "شكراً للمشاهدة",
    "شكرا للمشاهدة",
    "الترجمة العربية",
    "thank you for watching",
    "thanks for watching",
    "subtitles by",
    "you",
}


class TtsRequest(BaseModel):
    text: str
    language: str = "ar"


class SpeechEngineState:
    def __init__(self) -> None:
        self.device = "cpu"
        self.stt_name = "disabled"
        self.tts_name = "disabled"
        self.vad_name = "disabled"
        self.whisper = None
        self.silma = None
        self.piper = None
        self.silma_ref_audio: Optional[str] = None
        self.silma_ref_text: str = ""
        self.silma_nfe_step: int = int(os.environ.get("MEDICARE_SILMA_NFE_STEP", "12"))
        self.silma_precision: str = "bf16"
        self.tts_cache: OrderedDict[str, bytes] = OrderedDict()
        self._stt_lock = threading.Lock()
        self._tts_lock = threading.Lock()

    def load(self) -> None:
        self._load_stt_and_vad()
        self._load_tts()

    def _load_stt_and_vad(self) -> None:
        import ctranslate2
        from faster_whisper import WhisperModel

        cuda_count = 0
        try:
            cuda_count = ctranslate2.get_cuda_device_count()
        except Exception:
            cuda_count = 0

        prefer_device = os.environ.get("MEDICARE_SPEECH_DEVICE", "auto").strip().lower()
        use_cuda = (prefer_device in ("auto", "cuda")) and cuda_count > 0
        self.device = "cuda" if use_cuda else "cpu"

        model_id = os.environ.get(
            "MEDICARE_WHISPER_MODEL",
            "deepdml/faster-whisper-large-v3-turbo-ct2" if use_cuda else "Systran/faster-whisper-small",
        )
        compute_type = os.environ.get(
            "MEDICARE_WHISPER_COMPUTE",
            "int8_float16" if use_cuda else "int8",
        )
        cache_dir = os.environ.get("HF_HOME") or None

        t0 = time.perf_counter()
        self.whisper = WhisperModel(
            model_id,
            device=self.device,
            compute_type=compute_type,
            download_root=cache_dir,
            cpu_threads=min(8, os.cpu_count() or 4),
        )
        elapsed_ms = (time.perf_counter() - t0) * 1000
        self.stt_name = f"faster-whisper:{model_id}({compute_type})"
        self.vad_name = "silero-vad-v6-onnx"
        print(
            f"[speech-worker] STT loaded: {self.stt_name} on {self.device} in {elapsed_ms:.0f} ms",
            flush=True,
        )

    def _ensure_silma_windows_compat(self) -> None:
        """Allow silma_tts to import cleanly on Windows when enable_normalizer=False (pynini has no Win wheel)
        and allow reading WAV reference files without requiring an external ffmpeg binary."""
        import types

        if "nemo_text_processing" not in sys.modules:
            try:
                import nemo_text_processing  # type: ignore  # noqa: F401
            except ImportError:
                root = types.ModuleType("nemo_text_processing")
                tn = types.ModuleType("nemo_text_processing.text_normalization")
                norm = types.ModuleType("nemo_text_processing.text_normalization.normalize")

                class _UnavailableNormalizer:
                    def __init__(self, *args, **kwargs):
                        pass

                    def normalize(self, text: str, *args, **kwargs) -> str:
                        return text

                norm.Normalizer = _UnavailableNormalizer  # type: ignore[attr-defined]
                sys.modules["nemo_text_processing"] = root
                sys.modules["nemo_text_processing.text_normalization"] = tn
                sys.modules["nemo_text_processing.text_normalization.normalize"] = norm

        try:
            from pydub import AudioSegment

            orig_from_file = AudioSegment.from_file

            def _wav_safe_from_file(cls, file, format=None, *args, **kwargs):
                if format is None and isinstance(file, (str, Path)) and str(file).lower().endswith(".wav"):
                    return orig_from_file(str(file), format="wav", *args, **kwargs)
                return orig_from_file(file, format=format, *args, **kwargs)

            AudioSegment.from_file = classmethod(_wav_safe_from_file)  # type: ignore[assignment]
        except Exception:
            pass

    def _load_tts(self) -> None:
        tts_mode = os.environ.get("MEDICARE_LOCAL_TTS_ENGINE", "auto").strip().lower()
        if tts_mode == "disabled":
            self.tts_name = "disabled"
            return

        if tts_mode in ("auto", "silma"):
            try:
                self._ensure_silma_windows_compat()
                from importlib.resources import files as pkg_files
                from silma_tts.api import SilmaTTS

                t0 = time.perf_counter()
                hf_cache = os.environ.get("HF_HOME") or None
                ref_audio_override = os.environ.get("MEDICARE_SILMA_REF_AUDIO", "").strip()
                ref_text_override = os.environ.get("MEDICARE_SILMA_REF_TEXT", "").strip()

                if ref_audio_override and os.path.isfile(ref_audio_override) and ref_text_override:
                    self.silma_ref_audio = ref_audio_override
                    self.silma_ref_text = ref_text_override
                else:
                    # Use official MIT-licensed female reference sample bundled with silma-tts (F0 ~202 Hz),
                    # trimmed cleanly at a verified word boundary (3.64s) to cut DiT attention latency by >50%
                    # while preserving the exact female speaker timbre.
                    import soundfile as sf

                    samples_dir = pkg_files("silma_tts").joinpath("infer/ref_audio_samples")
                    candidate = str(samples_dir.joinpath("ar.ref.24k.wav"))
                    short_ref_dir = Path(os.environ.get("TEMP") or os.environ.get("TMP") or ".")
                    short_ref_path = short_ref_dir / "medicare_silma_ar_ref_364s.wav"
                    try:
                        wav_data, sr_ref = sf.read(candidate)
                        if wav_data.ndim > 1:
                            wav_data = wav_data.mean(axis=1)
                        sf.write(str(short_ref_path), wav_data[: int(3.64 * sr_ref)], sr_ref)
                        self.silma_ref_audio = str(short_ref_path)
                        self.silma_ref_text = os.environ.get(
                            "MEDICARE_SILMA_REF_TEXT",
                            "ويدقق النظر في القرآن الكريم وسائر الكتب السماوية",
                        )
                    except Exception:
                        self.silma_ref_audio = candidate
                        self.silma_ref_text = os.environ.get(
                            "MEDICARE_SILMA_REF_TEXT",
                            "ويدقق النظر في القرآن الكريم وسائر الكتب السماوية ويتبع مسالك الرسل العظام عليهم الصلاة والسلام.",
                        )

                self.silma = SilmaTTS(
                    device="cuda" if self.device == "cuda" else "cpu",
                    hf_cache_dir=hf_cache,
                    enable_normalizer=False,
                    force_tashkeel=os.environ.get("MEDICARE_SILMA_TASHKEEL", "false").lower() == "true",
                )
                self.silma_nfe_step = max(12, min(32, int(os.environ.get("MEDICARE_SILMA_NFE_STEP", "12"))))
                self.silma_precision = "bf16" if self.device == "cuda" else "fp32"
                self.tts_name = f"silma-tts-v1(nfe={self.silma_nfe_step},{self.silma_precision})"
                elapsed_ms = (time.perf_counter() - t0) * 1000
                print(
                    f"[speech-worker] TTS loaded: {self.tts_name} on {self.silma.device} in {elapsed_ms:.0f} ms",
                    flush=True,
                )
                # Warm CUDA kernels and pre-cache fixed greeting/guidance prompts in RAM so first greeting is instant.
                self._warmup_tts_cache()
                return
            except Exception as exc:
                print(f"[speech-worker] SILMA TTS not active ({type(exc).__name__}): {exc}", flush=True)

        if tts_mode in ("auto", "piper"):
            try:
                from huggingface_hub import hf_hub_download
                from piper.voice import PiperVoice

                t0 = time.perf_counter()
                repo_id = os.environ.get("MEDICARE_PIPER_REPO", "vadimbelsky/arabic-emirati-female-piper")
                model_file = os.environ.get("MEDICARE_PIPER_MODEL", "arabic-emirati-female-model.onnx")
                onnx_path = hf_hub_download(repo_id, model_file)
                cfg_path = hf_hub_download(repo_id, f"{model_file}.json")
                self.piper = PiperVoice.load(onnx_path, config_path=cfg_path)
                elapsed_ms = (time.perf_counter() - t0) * 1000
                self.tts_name = f"piper:{repo_id}"
                print(
                    f"[speech-worker] TTS loaded: {self.tts_name} on cpu in {elapsed_ms:.0f} ms",
                    flush=True,
                )
                return
            except Exception as exc:
                print(f"[speech-worker] Piper TTS not active ({type(exc).__name__}): {exc}", flush=True)

        self.tts_name = "disabled"

    def transcribe(self, pcm16: bytes, language_hint: str) -> dict:
        if self.whisper is None:
            raise HTTPException(status_code=503, detail="STT engine not loaded")
        audio = np.frombuffer(pcm16, dtype=np.int16).astype(np.float32) / 32768.0
        if audio.size < int(SAMPLE_RATE * 0.15):
            return {"text": "", "language": language_hint, "elapsedMs": 0.0}

        # Guard against near-silent buffers before invoking Whisper.
        rms = float(np.sqrt(np.mean(audio * audio)))
        if rms < 0.004:
            return {"text": "", "language": language_hint, "elapsedMs": 0.0}

        t_req = time.perf_counter()
        with self._stt_lock:
            t_infer = time.perf_counter()
            queue_wait_ms = (t_infer - t_req) * 1000
            segments, info = self.whisper.transcribe(
                audio,
                language="en" if language_hint == "en" else "ar",
                beam_size=1,
                best_of=1,
                temperature=0.0,
                vad_filter=True,
                vad_parameters={"min_silence_duration_ms": 380, "speech_pad_ms": 220},
                condition_on_previous_text=False,
                no_speech_threshold=0.6,
                log_prob_threshold=-1.0,
                compression_ratio_threshold=2.2,
                without_timestamps=True,
            )
            parts = [seg.text.strip() for seg in segments if seg.text and seg.text.strip()]
            infer_ms = (time.perf_counter() - t_infer) * 1000
        elapsed_ms = (time.perf_counter() - t_req) * 1000
        text = " ".join(parts).strip()

        # Filter known Whisper silence hallucinations.
        normalized = text.lower().strip(" .،؟!,")
        if normalized in HALLUCINATION_PHRASES or len(normalized) < 2:
            text = ""

        return {
            "text": text,
            "language": getattr(info, "language", language_hint) or language_hint,
            "elapsedMs": round(elapsed_ms, 1),
            "queueWaitMs": round(queue_wait_ms, 1),
            "inferenceMs": round(infer_ms, 1),
        }

    def _warmup_tts_cache(self) -> None:
        if os.environ.get("MEDICARE_SILMA_SKIP_WARMUP", "false").lower() == "true":
            return
        warmup_phrases = [
            "مرحبًا، أنا ميدي كير، مساعدك الصحي.",
            "كيف يمكنني مساعدتك اليوم؟",
        ]
        t0 = time.perf_counter()
        for phrase in warmup_phrases:
            try:
                self.synthesize(phrase, "ar")
            except Exception as exc:
                print(f"[speech-worker] Warmup skipped ({type(exc).__name__}): {exc}", flush=True)
                return
        print(
            f"[speech-worker] TTS warmup & greeting RAM pre-cache ready in {(time.perf_counter() - t0) * 1000:.0f} ms",
            flush=True,
        )

    def synthesize(self, text: str, language: str) -> tuple[bytes, str, float, float]:
        if self.silma is None and self.piper is None:
            raise HTTPException(status_code=503, detail="Local TTS engine not active")

        clean = text.strip()
        if not clean or len(clean) > MAX_TTS_CHARS:
            raise HTTPException(status_code=400, detail="Invalid TTS text length")

        cache_key = f"{language}:{clean}"
        if cache_key in self.tts_cache:
            self.tts_cache.move_to_end(cache_key)
            return self.tts_cache[cache_key], self.tts_name, 0.0, 0.0

        t_req = time.perf_counter()
        with self._tts_lock:
            t_infer = time.perf_counter()
            queue_wait_ms = (t_infer - t_req) * 1000
            if cache_key in self.tts_cache:
                self.tts_cache.move_to_end(cache_key)
                return self.tts_cache[cache_key], self.tts_name, round(queue_wait_ms, 1), 0.0
            if self.silma is not None and self.silma_ref_audio:
                import torch

                use_tashkeel = os.environ.get("MEDICARE_SILMA_TASHKEEL", "false").lower() == "true"
                if self.device == "cuda" and torch.cuda.is_available():
                    use_bf16 = torch.cuda.is_bf16_supported()
                    amp_dtype = torch.bfloat16 if use_bf16 else torch.float16
                    with torch.inference_mode(), torch.amp.autocast("cuda", dtype=amp_dtype):
                        wav_arr, sr, _ = self.silma.infer(
                            ref_file=self.silma_ref_audio,
                            ref_text=self.silma_ref_text,
                            gen_text=clean,
                            remove_silence=False,
                            force_tashkeel=use_tashkeel,
                            nfe_step=self.silma_nfe_step,
                        )
                else:
                    with torch.inference_mode():
                        wav_arr, sr, _ = self.silma.infer(
                            ref_file=self.silma_ref_audio,
                            ref_text=self.silma_ref_text,
                            gen_text=clean,
                            remove_silence=False,
                            force_tashkeel=use_tashkeel,
                            nfe_step=self.silma_nfe_step,
                        )
                wav_bytes = _float_audio_to_wav_bytes(wav_arr, int(sr))
                if len(wav_bytes) <= 44:
                    raise HTTPException(status_code=500, detail="Generated empty audio")
            else:
                chunks = list(self.piper.synthesize(clean))
                pcm = b"".join(c.audio_int16_bytes for c in chunks)
                sr = chunks[0].sample_rate if chunks else self.piper.config.sample_rate
                buf = io.BytesIO()
                with wave.open(buf, "wb") as wf:
                    wf.setnchannels(1)
                    wf.setsampwidth(2)
                    wf.setframerate(int(sr))
                    wf.writeframes(pcm)
                wav_bytes = buf.getvalue()
            infer_ms = (time.perf_counter() - t_infer) * 1000
            if len(clean) <= 180:
                self.tts_cache[cache_key] = wav_bytes
                while len(self.tts_cache) > STATIC_CACHE_MAX_ITEMS:
                    self.tts_cache.popitem(last=False)
        print(
            f"[speech-worker] TTS generated {len(wav_bytes)} bytes (queue={queue_wait_ms:.0f}ms, infer={infer_ms:.0f}ms)",
            flush=True,
        )

        return wav_bytes, self.tts_name, round(queue_wait_ms, 1), round(infer_ms, 1)


def _float_audio_to_wav_bytes(samples: np.ndarray, sample_rate: int) -> bytes:
    arr = np.asarray(samples, dtype=np.float32).squeeze()
    if arr.ndim == 0 or arr.size == 0:
        return b""
    arr = np.nan_to_num(arr, nan=0.0, posinf=1.0, neginf=-1.0)
    arr = np.clip(arr, -1.0, 1.0)
    pcm16 = (arr * 32767.0).astype(np.int16)
    buf = io.BytesIO()
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(sample_rate)
        wf.writeframes(pcm16.tobytes())
    return buf.getvalue()


state = SpeechEngineState()
app = FastAPI(title="MediCareAI Local Speech Worker", docs_url=None, redoc_url=None)


@app.on_event("startup")
def _startup() -> None:
    state.load()


@app.get("/health")
def health() -> dict:
    return {
        "status": "ready" if state.whisper is not None else "starting",
        "stt": state.stt_name,
        "tts": state.tts_name,
        "vad": state.vad_name,
        "device": state.device,
    }


@app.post("/stt")
async def stt_endpoint(request: Request, lang: str = Query(default="ar")) -> dict:
    body = await request.body()
    if len(body) < 3200 or len(body) > MAX_PCM_BYTES:
        raise HTTPException(status_code=400, detail="PCM buffer out of bounds")
    return state.transcribe(body, "en" if lang.lower() == "en" else "ar")


@app.post("/tts")
def tts_endpoint(req: TtsRequest) -> Response:
    wav_bytes, provider, queue_wait_ms, infer_ms = state.synthesize(req.text, req.language)
    return Response(
        content=wav_bytes,
        media_type="audio/wav",
        headers={
            "Cache-Control": "no-store",
            "X-Speech-Provider": provider,
            "X-Queue-Wait-Ms": f"{queue_wait_ms:.1f}",
            "X-Inference-Ms": f"{infer_ms:.1f}",
        },
    )


def main() -> None:
    host = os.environ.get("MEDICARE_SPEECH_HOST", "127.0.0.1").strip()
    if host not in ("127.0.0.1", "localhost", "::1"):
        raise SystemExit("Refusing to bind speech worker on non-loopback interface.")
    port = int(os.environ.get("MEDICARE_SPEECH_PORT", "5109"))
    uvicorn.run(app, host=host, port=port, log_level="warning")


if __name__ == "__main__":
    main()
