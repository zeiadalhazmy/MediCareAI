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
    /// Speech-active RMS normalization + smooth tanh soft-knee limiter for hardware DAC playback
    /// (especially LM386 bench_limited MAX_DAC=16). Raises quiet speech syllables so all 17 DAC
    /// levels [0..16] are utilized cleanly while preserving pure silence and preventing clipping.
    /// </summary>
    public static byte[] NormalizeSpeechForDacPcm16(
        ReadOnlySpan<byte> inputPcm16,
        double targetActiveRms = 10500.0,
        double maxGain = 6.0,
        double kneeThreshold = 22000.0,
        double ceiling = 31000.0)
    {
        var count = inputPcm16.Length / 2;
        if (count <= 0) return [];

        var peak = 0;
        for (var i = 0; i < count; i++)
        {
            var s = BinaryPrimitives.ReadInt16LittleEndian(inputPcm16.Slice(i * 2, 2));
            var abs = s == short.MinValue ? 32768 : Math.Abs((int)s);
            if (abs > peak) peak = abs;
        }
        if (peak < 32)
        {
            return inputPcm16[..(count * 2)].ToArray();
        }

        var activeFloor = Math.Max(64.0, peak * 0.04);
        double activeSumSq = 0;
        var activeCount = 0;
        for (var i = 0; i < count; i++)
        {
            var s = BinaryPrimitives.ReadInt16LittleEndian(inputPcm16.Slice(i * 2, 2));
            if (Math.Abs((int)s) > activeFloor)
            {
                activeSumSq += (double)s * s;
                activeCount++;
            }
        }

        var activeRms = activeCount > 0 ? Math.Sqrt(activeSumSq / activeCount) : peak * 0.5;
        var gain = Math.Clamp(targetActiveRms / Math.Max(activeRms, 1.0), 0.5, maxGain);
        var headroom = Math.Max(1000.0, ceiling - kneeThreshold);

        var output = new byte[count * 2];
        for (var i = 0; i < count; i++)
        {
            var s = BinaryPrimitives.ReadInt16LittleEndian(inputPcm16.Slice(i * 2, 2));
            var scaled = s * gain;
            var abs = Math.Abs(scaled);
            double limited;
            if (abs <= kneeThreshold)
            {
                limited = scaled;
            }
            else
            {
                var shaped = kneeThreshold + headroom * Math.Tanh((abs - kneeThreshold) / headroom);
                limited = scaled < 0 ? -shaped : shaped;
            }
            var q = (short)Math.Clamp((int)Math.Round(limited), short.MinValue, short.MaxValue);
            BinaryPrimitives.WriteInt16LittleEndian(output.AsSpan(i * 2, 2), q);
        }
        return output;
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
            // Downsampling (e.g. 24 kHz SILMA -> 8 kHz ESP32): 15-tap Hann-windowed sinc anti-aliasing
            // low-pass FIR filter (fc = 0.425 * outputRateHz) prevents high-frequency sibilant aliasing.
            const int taps = 15;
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
