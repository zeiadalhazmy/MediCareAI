using System.Buffers.Binary;

namespace MediCareAI.Application;

/// <summary>
/// Pure deterministic PCM16 mono resampling and WAV extraction utility for Dual-ESP32 Audio Node
/// interoperability (zero external dependencies; keeps Clean Architecture Application layer pure).
/// Handles 8 kHz <-> 16 kHz STT upsampling for Faster-Whisper and 24 kHz WAV -> 8 kHz / 16 kHz
/// anti-aliased decimation for ESP32 DAC progressive playback.
/// </summary>
public static class PcmAudioProcessor
{
    public const int WhisperSampleRateHz = 16000;
    public const int MinSupportedRateHz = 4000;
    public const int MaxSupportedRateHz = 48000;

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
            // Downsampling (e.g. 24 kHz SILMA -> 8 kHz ESP32): box-average anti-aliasing across source window.
            for (var i = 0; i < outSamples; i++)
            {
                var start = i * ratio;
                var end = (i + 1) * ratio;
                var first = Math.Clamp((int)Math.Floor(start), 0, inSamples - 1);
                var last = Math.Clamp((int)Math.Ceiling(end) - 1, first, inSamples - 1);
                double sum = 0;
                var count = 0;
                for (var s = first; s <= last; s++)
                {
                    sum += BinaryPrimitives.ReadInt16LittleEndian(inputPcm16.Slice(s * 2, 2));
                    count++;
                }
                var avg = (int)Math.Round(sum / Math.Max(1, count));
                BinaryPrimitives.WriteInt16LittleEndian(
                    output.AsSpan(i * 2, 2),
                    (short)Math.Clamp(avg, short.MinValue, short.MaxValue));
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
