"""Offline, batched six-second recognizers for sparse whole-book jobs."""
import threading
from pathlib import Path


class SparseUnavailable(RuntimeError):
    """The host has no usable sparse model; an English job may use dense CTC."""


_residents = {}
_lock = threading.Lock()


def whisper_cpu_threads(env):
    """CTranslate2 fixes the thread pool at load time. Keep the two-thread default unless opted in."""
    from cpu_share import physical_cores
    try:
        requested = int(env.get("ALIGNMENT_SPARSE_WHISPER_CPU_THREADS", ""))
    except (ValueError, TypeError):
        return 2
    return min(requested, physical_cores()) if requested > 0 else 2


class Whisper:
    def __init__(self, path, device, cpu_threads=2):
        from faster_whisper import WhisperModel
        self.model = WhisperModel(str(path), device=device, compute_type="float16" if device == "cuda" else "int8",
                                  cpu_threads=cpu_threads, local_files_only=True)
        self.cpu_threads = cpu_threads
        self.device = device
        self.name = "whisper-local-" + device

    def recognize(self, clips, language):
        import numpy as np
        from faster_whisper.tokenizer import Tokenizer
        tokenizer = Tokenizer(self.model.hf_tokenizer, True, task="transcribe", language=language)
        prompt = self.model.get_prompt(tokenizer, [], without_timestamps=True)
        features = np.stack([self.model.feature_extractor(clip)[:, :3000] for clip in clips])
        encoded = self.model.encode(features)
        seconds = max(len(clip) / 16000 for clip in clips)
        results = self.model.model.generate(encoded, [prompt] * len(clips), beam_size=1,
                                            max_length=int(seconds * (6 if language == "zh" else 10) + 16),
                                            no_repeat_ngram_size=3)
        tokens = [[token for token in row.sequences_ids[0] if token < tokenizer.eot] for row in results]
        aligned = self.model.find_alignment(tokenizer, tokens, encoded, [round(len(clip) / 160) for clip in clips])
        return [[(word["word"], float(word["start"]), float(word["end"])) for word in row
                 if word["end"] > word["start"] and word["end"] <= len(clip) / 16000 + .1]
                for row, clip in zip(aligned, clips)]


class EnglishCtc:
    def __init__(self, media_folder):
        from ctc_acoustic import resident_model
        self.model = resident_model(media_folder)
        if self.model.device.type != "cuda":
            raise SparseUnavailable("The English Wav2Vec2 model is not on the GPU.")
        self.device = "cuda"
        self.name = "wav2vec2-base-cuda"

    def recognize(self, clips, _language):
        rows = self.model.encode_chunks([(clip, 0, len(clip), 0) for clip in clips])
        result = []
        for emissions, boundaries in rows:
            if emissions is None:
                result.append([])
                continue
            ids = emissions[0].argmax(-1).cpu().tolist()
            result.append([(self.model.labels[token], boundary / 16000, boundary / 16000 + .02)
                           for i, (token, boundary) in enumerate(zip(ids, boundaries))
                           if token and (not i or ids[i - 1] != token)])
        return result


class GermanCtc:
    def __init__(self, path):
        import torch
        from transformers import AutoModelForCTC, AutoTokenizer
        self.torch = torch
        self.model = AutoModelForCTC.from_pretrained(str(path), local_files_only=True, weights_only=True).eval().cuda()
        tokenizer = AutoTokenizer.from_pretrained(str(path), local_files_only=True)
        self.vocabulary = {value: key for key, value in tokenizer.get_vocab().items()}
        self.blank = self.model.config.pad_token_id
        self.device = "cuda"
        self.name = "wav2vec2-german-cuda"

    def recognize(self, clips, _language):
        import numpy as np
        torch = self.torch
        # Clip lengths may differ at a retry; right-pad without using padding as speech.
        width = max(map(len, clips))
        batch = np.zeros((len(clips), width), dtype=np.float32)
        for i, clip in enumerate(clips):
            batch[i, :len(clip)] = (clip - clip.mean()) / (clip.var() + 1e-7) ** .5
        with torch.inference_mode(), torch.autocast("cuda", dtype=torch.float16):
            ids = self.model(torch.from_numpy(batch).cuda()).logits.argmax(-1).cpu().tolist()
        return [[(self.vocabulary.get(token, ""), i * .02, i * .02 + .02)
                 for i, token in enumerate(row) if i * .02 < len(clip) / 16000
                 and token != self.blank and (not i or row[i - 1] != token)
                 and len(self.vocabulary.get(token, "")) == 1]
                for row, clip in zip(ids, clips)]


def recognizer(language, device, media_folder, env):
    """Load local weights only; a missing specialist falls back to local Whisper."""
    try:
        import rapidfuzz  # noqa: F401 - sparse text location requires it
    except ImportError as error:
        raise SparseUnavailable("Sparse text matching requires rapidfuzz.") from error
    device = "cuda" if str(device).startswith("cuda") else "cpu"
    attempts = []
    german = env.get("ALIGNMENT_SPARSE_GERMAN_MODEL")
    whisper = env.get("ALIGNMENT_SPARSE_WHISPER_MODEL")
    if device == "cuda" and language == "en":
        attempts.append(("English Wav2Vec2", ("en", device, str(media_folder)), lambda: EnglishCtc(media_folder)))
    if device == "cuda" and language == "de" and german and Path(german).is_dir():
        attempts.append(("German Wav2Vec2", ("de", device, german), lambda: GermanCtc(german)))
    if whisper and Path(whisper).is_dir():
        threads = whisper_cpu_threads(env)
        if device == "cuda":
            attempts.append(("Whisper Tiny", ("whisper", "cuda", whisper), lambda: Whisper(whisper, "cuda")))
        attempts.append(("CPU Whisper Tiny", ("whisper", "cpu", whisper, threads),
                         lambda: Whisper(whisper, "cpu", threads)))
    errors = []
    for name, key, load in attempts:
        try:
            with _lock:
                if key not in _residents:
                    _residents[key] = load()
                return _residents[key]
        except Exception as error:  # one missing model must not take away the alternatives
            errors.append(f"{name}: {error}")
    raise SparseUnavailable("No local sparse model is available" + (": " + "; ".join(errors) if errors else "."))
