using System.Buffers.Binary;

namespace MediCareAI.Application;

public readonly record struct PcmSignalStats(
    int SampleCount,
    double Rms,
    int PeakAbs,
    int ClippedSamples,
    double DurationMs);

/// <summary>
/// Pure deterministic PCM16 mono resampling, anti-aliased FIR decimation, speech-aware DRC
/// loudness normalization for LM386 bench_limited DAC playback, and WAV extraction utility
/// (zero external dependencies; keeps Clean Architecture Application layer pure).
/// </summary>
public static class PcmAudioProcessor
{
    public const int WhisperSampleRateHz = 16000;
    public const int MinSupportedRateHz = 4000;
    public const int MaxSupportedRateHz = 48000;

    public static PcmSignalStats ComputePcm16Stats(ReadOnlySpan<byte> pcm16, int sampleRateHz)
    {
        var count = pcm16.Length / 2;
        if (count <= 0) return new PcmSignalStats(0, 0, 0, 0, 0);

        double sumSq = 0;
        var peak = 0;
        var clipped = 0;
        for (var i = 0; i < count; i++)
        {
            var s = BinaryPrimitives.ReadInt16LittleEndian(pcm16.Slice(i * 2, 2));
            var abs = s == short.MinValue ? 32768 : Math.Abs((int)s);
            if (abs > peak) peak = abs;
            if (abs >= 32760) clipped++;
            sumSq += (double)s * s;
        }

        var rms = Math.Sqrt(sumSq / count);
        var durMs = sampleRateHz > 0 ? (count * 1000.0 / sampleRateHz) : 0;
        return new PcmSignalStats(count, rms, peak, clipped, durMs);
    }

    /// <summary>
    /// LM386 vocal clarity conditioning pipeline for bench_limited MAX_DAC=16 playback:
    /// 1. 300 Hz 2nd-order Butterworth high-pass filter (removes wasted sub-300 Hz rumble that rattles
    ///    tiny LM386 speakers and consumes limited 0..16 DAC headroom).
    /// 2. +3.5 dB consonant presence peaking EQ at 2100 Hz (Q=0.85) for crisp Arabic intelligibility.
    /// 3. Pre-normalization + fast-attack (4 ms) / smooth-release (65 ms) 4:1 dynamic range compressor
    ///    with smooth silence gate (pure zero in silence) and soft tanh ceiling (no hard clipping).
    /// </summary>
    public static byte[] NormalizeSpeechForDacPcm16(
        ReadOnlySpan<byte> inputPcm16,
        int sampleRateHz = 8000,
        double targetPreRms = 10000.0,
        double maxPreGain = 8.0,
        double kneeThreshold = 24000.0,
        double ceiling = 31600.0)
    {
        var count = inputPcm16.Length / 2;
        if (count <= 0) return [];
        var fs = Math.Clamp(sampleRateHz, MinSupportedRateHz, MaxSupportedRateHz);

        var buf = new double[count];
        var rawPeak = 0.0;
        for (var i = 0; i < count; i++)
        {
            var s = BinaryPrimitives.ReadInt16LittleEndian(inputPcm16.Slice(i * 2, 2));
            buf[i] = s;
            var a = Math.Abs((double)s);
            if (a > rawPeak) rawPeak = a;
        }
        if (rawPeak < 32.0)
        {
            return inputPcm16[..(count * 2)].ToArray();
        }

        // 1. 300 Hz 2nd-order Butterworth High-Pass Filter (Direct Form II Transposed)
        ApplyBiquadHighPass(buf, fs, cutoffHz: 300.0, q: 0.70710678);

        // 2. +3.5 dB Arabic consonant presence peaking EQ at 2100 Hz (only when Nyquist allows)
        if (fs >= 6000)
        {
            ApplyBiquadPeaking(buf, fs, centerHz: Math.Min(2100.0, fs * 0.35), gainDb: 3.5, q: 0.85);
        }

        // 3. Speech-active pre-normalization
        var peak = 1.0;
        for (var i = 0; i < count; i++)
        {
            var a = Math.Abs(buf[i]);
            if (a > peak) peak = a;
        }
        var activeFloor = Math.Max(48.0, peak * 0.03);
        double activeSumSq = 0;
        var activeCount = 0;
        for (var i = 0; i < count; i++)
        {
            if (Math.Abs(buf[i]) > activeFloor)
            {
                activeSumSq += buf[i] * buf[i];
                activeCount++;
            }
        }
        var activeRms = activeCount > 0 ? Math.Sqrt(activeSumSq / activeCount) : peak * 0.5;
        var preGain = Math.Clamp(targetPreRms / Math.Max(activeRms, 1.0), 0.5, maxPreGain);

        // 4. Fast-attack / smooth-release 4:1 dynamic range compressor + smooth silence gate + soft limiter
        var att = Math.Exp(-1.0 / (fs * 0.004)); // 4 ms attack
        var rel = Math.Exp(-1.0 / (fs * 0.065)); // 65 ms release
        const double compThreshold = 5500.0;
        const double compRatio = 4.0;
        const double makeupGain = 2.35;
        const double maxDynamicGain = 5.0;
        const double silenceGateFloor = 240.0;
        var headroom = Math.Max(1000.0, ceiling - kneeThreshold);

        var env = 0.0;
        var output = new byte[count * 2];
        for (var i = 0; i < count; i++)
        {
            var x = buf[i] * preGain;
            var a = Math.Abs(x);
            env = a > env ? (att * env + (1.0 - att) * a) : (rel * env + (1.0 - rel) * a);

            double g;
            if (env < silenceGateFloor)
            {
                var r = env / silenceGateFloor;
                g = r * r;
            }
            else
            {
                if (env > compThreshold)
                {
                    var compressedEnv = compThreshold * Math.Pow(env / compThreshold, 1.0 / compRatio);
                    g = (compressedEnv / env) * makeupGain;
                }
                else
                {
                    g = makeupGain;
                }
                if (g > maxDynamicGain) g = maxDynamicGain;
            }

            var scaled = x * g;
            var sa = Math.Abs(scaled);
            double limited;
            if (sa <= kneeThreshold)
            {
                limited = scaled;
            }
            else
            {
                var shaped = kneeThreshold + headroom * Math.Tanh((sa - kneeThreshold) / headroom);
                limited = scaled < 0 ? -shaped : shaped;
            }
            var q = (short)Math.Clamp((int)Math.Round(limited), short.MinValue, short.MaxValue);
            BinaryPrimitives.WriteInt16LittleEndian(output.AsSpan(i * 2, 2), q);
        }
        return output;
    }

    private static void ApplyBiquadHighPass(double[] samples, double fs, double cutoffHz, double q)
    {
        var w0 = 2.0 * Math.PI * cutoffHz / fs;
        var alpha = Math.Sin(w0) / (2.0 * q);
        var c = Math.Cos(w0);
        var a0 = 1.0 + alpha;
        var b0 = (1.0 + c) * 0.5 / a0;
        var b1 = -(1.0 + c) / a0;
        var b2 = b0;
        var a1 = -2.0 * c / a0;
        var a2 = (1.0 - alpha) / a0;
        ApplyBiquadInPlace(samples, b0, b1, b2, a1, a2);
    }

    private static void ApplyBiquadPeaking(double[] samples, double fs, double centerHz, double gainDb, double q)
    {
        var aAmp = Math.Pow(10.0, gainDb / 40.0);
        var w0 = 2.0 * Math.PI * centerHz / fs;
        var alpha = Math.Sin(w0) / (2.0 * q);
        var c = Math.Cos(w0);
        var a0 = 1.0 + alpha / aAmp;
        var b0 = (1.0 + alpha * aAmp) / a0;
        var b1 = (-2.0 * c) / a0;
        var b2 = (1.0 - alpha * aAmp) / a0;
        var a1 = (-2.0 * c) / a0;
        var a2 = (1.0 - alpha / aAmp) / a0;
        ApplyBiquadInPlace(samples, b0, b1, b2, a1, a2);
    }

    private static void ApplyBiquadInPlace(double[] samples, double b0, double b1, double b2, double a1, double a2)
    {
        double z1 = 0, z2 = 0;
        for (var i = 0; i < samples.Length; i++)
        {
            var xi = samples[i];
            var yi = b0 * xi + z1;
            z1 = b1 * xi - a1 * yi + z2;
            z2 = b2 * xi - a2 * yi;
            samples[i] = yi;
        }
    }

    public static byte[] ResamplePcm16Mono(ReadOnlySpan<byte> inputPcm16, int inputRateHz, int outputRateHz)
    {
        if (inputPcm16.Length < 2 || inputRateHz < MinSupportedRateHz || inputRateHz > MaxSupportedRateHz ||
            outputRateHz < MinSupportedRateHz || outputRateHz > MaxSupportedRateHz)
        {
            return [];
        }

        var inSamples = inputPcm16.Length / 2;
        if (inputRateHz == outputRateHz)
        {
            return inputPcm16[..(inSamples * 2)].ToArray();
        }

        var outSamples = (int)Math.Max(1, Math.Round((double)inSamples * outputRateHz / inputRateHz));
        var output = new byte[outSamples * 2];
        var ratio = (double)inputRateHz / outputRateHz;

        if (ratio > 1.0)
        {
            // Downsampling (e.g. 24 kHz SILMA -> 8 kHz ESP32): 21-tap Hann-windowed sinc anti-aliasing
            // low-pass FIR filter (fc = 0.425 * outputRateHz) prevents high-frequency sibilant aliasing.
            const int taps = 21;
            const int half = taps / 2;
            var fcNorm = 0.425 * outputRateHz / inputRateHz; // cycles per input sample
            Span<double> kernel = stackalloc double[taps];
            double kSum = 0;
            for (var k = 0; k < taps; k++)
            {
                var n = k - half;
                var sinc = n == 0 ? 2.0 * fcNorm : Math.Sin(2.0 * Math.PI * fcNorm * n) / (Math.PI * n);
                var hann = 0.5 * (1.0 - Math.Cos(2.0 * Math.PI * k / (taps - 1)));
                kernel[k] = sinc * hann;
                kSum += kernel[k];
            }
            for (var k = 0; k < taps; k++) kernel[k] /= Math.Max(kSum, 1e-12);

            for (var i = 0; i < outSamples; i++)
            {
                var center = i * ratio;
                var cIdx = (int)Math.Round(center);
                double acc = 0;
                for (var k = 0; k < taps; k++)
                {
                    var sIdx = Math.Clamp(cIdx + k - half, 0, inSamples - 1);
                    acc += BinaryPrimitives.ReadInt16LittleEndian(inputPcm16.Slice(sIdx * 2, 2)) * kernel[k];
                }
                BinaryPrimitives.WriteInt16LittleEndian(
                    output.AsSpan(i * 2, 2),
                    (short)Math.Clamp((int)Math.Round(acc), short.MinValue, short.MaxValue));
            }
        }
        else
        {
            // Upsampling (e.g. 8 kHz MAX4466 -> 16 kHz Faster-Whisper): smooth linear interpolation.
            for (var i = 0; i < outSamples; i++)
            {
                var srcPos = i * ratio;
                var idx0 = Math.Clamp((int)Math.Floor(srcPos), 0, inSamples - 1);
                var idx1 = Math.Min(idx0 + 1, inSamples - 1);
                var frac = srcPos - idx0;
                var v0 = BinaryPrimitives.ReadInt16LittleEndian(inputPcm16.Slice(idx0 * 2, 2));
                var v1 = BinaryPrimitives.ReadInt16LittleEndian(inputPcm16.Slice(idx1 * 2, 2));
                var interp = (int)Math.Round(v0 + (v1 - v0) * frac);
                BinaryPrimitives.WriteInt16LittleEndian(
                    output.AsSpan(i * 2, 2),
                    (short)Math.Clamp(interp, short.MinValue, short.MaxValue));
            }
        }

        return output;
    }

    public static byte[] WrapPcm16AsWav(ReadOnlySpan<byte> pcm16Mono, int sampleRateHz)
    {
        var dataLen = pcm16Mono.Length & ~1;
        var wav = new byte[44 + dataLen];
        "RIFF"u8.CopyTo(wav.AsSpan(0, 4));
        BinaryPrimitives.WriteUInt32LittleEndian(wav.AsSpan(4, 4), (uint)(36 + dataLen));
        "WAVE"u8.CopyTo(wav.AsSpan(8, 4));
        "fmt "u8.CopyTo(wav.AsSpan(12, 4));
        BinaryPrimitives.WriteUInt32LittleEndian(wav.AsSpan(16, 4), 16);
        BinaryPrimitives.WriteUInt16LittleEndian(wav.AsSpan(20, 2), 1); // PCM
        BinaryPrimitives.WriteUInt16LittleEndian(wav.AsSpan(22, 2), 1); // mono
        BinaryPrimitives.WriteUInt32LittleEndian(wav.AsSpan(24, 4), (uint)sampleRateHz);
        BinaryPrimitives.WriteUInt32LittleEndian(wav.AsSpan(28, 4), (uint)(sampleRateHz * 2));
        BinaryPrimitives.WriteUInt16LittleEndian(wav.AsSpan(32, 2), 2);
        BinaryPrimitives.WriteUInt16LittleEndian(wav.AsSpan(34, 2), 16);
        "data"u8.CopyTo(wav.AsSpan(36, 4));
        BinaryPrimitives.WriteUInt32LittleEndian(wav.AsSpan(40, 4), (uint)dataLen);
        pcm16Mono[..dataLen].CopyTo(wav.AsSpan(44, dataLen));
        return wav;
    }

    /// <summary>
    /// Extracts mono 16-bit signed PCM from a RIFF/WAVE payload (handling arbitrary sub-chunks)
    /// and resamples cleanly to targetSampleRateHz.
    /// </summary>
    public static bool TryConvertWavToPcm16Mono(
        ReadOnlySpan<byte> wavBytes,
        int targetSampleRateHz,
        out byte[] pcm16Out,
        out int sourceSampleRateHz)
    {
        pcm16Out = [];
        sourceSampleRateHz = 0;
        if (wavBytes.Length < 44) return false;
        if (!wavBytes[..4].SequenceEqual("RIFF"u8) || !wavBytes.Slice(8, 4).SequenceEqual("WAVE"u8))
            return false;

        int audioFormat = 0;
        int channels = 0;
        int sampleRate = 0;
        int bitsPerSample = 0;
        ReadOnlySpan<byte> dataChunk = default;

        var offset = 12;
        while (offset + 8 <= wavBytes.Length)
        {
            var chunkId = wavBytes.Slice(offset, 4);
            var chunkSize = (int)BinaryPrimitives.ReadUInt32LittleEndian(wavBytes.Slice(offset + 4, 4));
            var payloadStart = offset + 8;
            if (chunkSize < 0 || payloadStart + chunkSize > wavBytes.Length)
                break;

            if (chunkId.SequenceEqual("fmt "u8) && chunkSize >= 16)
            {
                audioFormat = BinaryPrimitives.ReadUInt16LittleEndian(wavBytes.Slice(payloadStart, 2));
                channels = BinaryPrimitives.ReadUInt16LittleEndian(wavBytes.Slice(payloadStart + 2, 2));
                sampleRate = (int)BinaryPrimitives.ReadUInt32LittleEndian(wavBytes.Slice(payloadStart + 4, 4));
                bitsPerSample = BinaryPrimitives.ReadUInt16LittleEndian(wavBytes.Slice(payloadStart + 14, 2));
            }
            else if (chunkId.SequenceEqual("data"u8))
            {
                dataChunk = wavBytes.Slice(payloadStart, chunkSize);
            }

            offset = payloadStart + chunkSize + (chunkSize & 1); // RIFF word-aligned
        }

        if (audioFormat != 1 || bitsPerSample != 16 || channels is < 1 or > 2 ||
            sampleRate < MinSupportedRateHz || sampleRate > MaxSupportedRateHz || dataChunk.Length < 2)
        {
            return false;
        }

        sourceSampleRateHz = sampleRate;
        byte[] monoPcm;
        if (channels == 1)
        {
            monoPcm = dataChunk[..(dataChunk.Length & ~1)].ToArray();
        }
        else
        {
            var frames = dataChunk.Length / 4;
            monoPcm = new byte[frames * 2];
            for (var i = 0; i < frames; i++)
            {
                var l = BinaryPrimitives.ReadInt16LittleEndian(dataChunk.Slice(i * 4, 2));
                var r = BinaryPrimitives.ReadInt16LittleEndian(dataChunk.Slice(i * 4 + 2, 2));
                var avg = (short)((l + r) / 2);
                BinaryPrimitives.WriteInt16LittleEndian(monoPcm.AsSpan(i * 2, 2), avg);
            }
        }

        pcm16Out = ResamplePcm16Mono(monoPcm, sampleRate, targetSampleRateHz);
        return pcm16Out.Length >= 2;
    }
}
