"""Text location and conservative interpolation for sparse whole-book alignment.

Only speech supported by unique text is used as an anchor. Between nearby, increasing
anchors we interpolate on a speech-weighted clock; there is no edge extrapolation.
"""
from array import array
from bisect import bisect_left, bisect_right
from collections import Counter
from statistics import median
import re

try:
    from opencc import OpenCC
    _CHINESE = OpenCC("t2s")
except ImportError:
    _CHINESE = None


def normalize(value):
    value = value.casefold()
    if _CHINESE is not None:
        value = _CHINESE.convert(value)
    return "".join(char for char in value if char.isalnum())


# Text, not an EPUB's often unreliable dc:language, decides among the supported
# languages when there is enough evidence. Never override an explicitly unsupported
# language with a supported one, even when their scripts overlap.
_LANGUAGE_WORDS = {
    "en": set("the and of to was in that he she it had as with his her said for you on but not at from they were alice".split()),
    "de": set("der die das und ein eine einer einen ist nicht sich sie er es war mit auf von zu den dem des als hatte ich im wie für aber auch man aus".split()),
    "fr": set("les des une dans pour qui que avec sur pas mais était est son elle nous vous ses aux".split()),
    "es": set("los las una para que con por del estaba como pero sus ella una los las".split()),
}
_TAGS = {"en": "en", "eng": "en", "english": "en", "de": "de", "deu": "de", "ger": "de", "german": "de",
         "zh": "zh", "zho": "zh", "chi": "zh", "cmn": "zh", "chinese": "zh", "mandarin": "zh"}


class Cancelled(Exception):
    pass


# A bridge may cover an omitted passage even when its average rate is within a
# broad absolute range. Bound both its relative rate and unexplained text.
MAX_BRIDGE_RATE_RATIO = 1.5
MAX_BRIDGE_EXTRA_SECONDS = 3.0
MAX_BRIDGE_EXTRA_CHARS = {"en": 45, "de": 45, "zh": 18}


def _check(should_stop):
    if should_stop and should_stop():
        raise Cancelled()


def detect_language(sentences, hint=""):
    tag = str(hint or "").lower().replace("_", "-").split("-")[0]
    if tag and tag not in _TAGS and tag not in ("und", "unknown", "mul", "mis", "zxx"):
        return None
    sample = " ".join(s["text"] if isinstance(s, dict) else s for s in sentences)[:500_000].casefold()
    letters = [c for c in sample if c.isalpha()]
    han = sum("\u3400" <= c <= "\u9fff" for c in letters)
    if han >= 30 and han / max(1, len(letters)) > .15:
        return "zh"
    words = re.findall(r"[^\W\d_]+", sample, re.UNICODE)
    counts = Counter(words)
    scores = {lang: sum(counts[w] for w in dictionary) for lang, dictionary in _LANGUAGE_WORDS.items()}
    scores["de"] += sum(counts[w] for w in counts if any(c in w for c in "äöüß")) * .5
    best = max(scores, key=scores.get)
    ordered = sorted(scores.values(), reverse=True)
    if scores[best] >= 8 and scores[best] >= max(ordered[1] * 1.3, ordered[1] + 4):
        return best if best in ("en", "de") else None
    return _TAGS.get(tag) or ("en" if not tag else None)


def _index(text, size, stride=3, should_stop=None):
    found = {}
    for i in range(0, max(0, len(text) - size + 1), stride):
        if i % 49152 == 0:
            _check(should_stop)
        key = text[i:i + size]
        found[key] = None if key in found else i
    return found


def _phonetic(text):
    from pypinyin import lazy_pinyin
    return "".join(lazy_pinyin(text, errors=lambda value: list(value)))


class TextIndex:
    def __init__(self, sentences, language, should_stop=None):
        self.language = language
        self.should_stop = should_stop
        self.ranges = []
        parts, position = [], 0
        for n, sentence in enumerate(sentences):
            if n % 1024 == 0:
                _check(should_stop)
            text = normalize(sentence["text"])
            parts.append(text)
            self.ranges.append((position, position + len(text)))
            position += len(text)
        self.text = "".join(parts)
        self.size = 5 if language == "zh" else 9
        self.index = _index(self.text, self.size, should_stop=should_stop)
        self.pinyin = None

    def _pinyin_index(self):
        if self.pinyin is None:
            from pypinyin import lazy_pinyin
            positions, output = array("I"), []
            for offset in range(0, len(self.text), 20000):
                _check(self.should_stop)
                parts = lazy_pinyin(self.text[offset:offset + 20000], errors=lambda value: list(value))
                for i, part in enumerate(parts, offset):
                    # The book is already simplified; pinyin output needs only
                    # case folding and filtering, not an OpenCC pass per syllable.
                    part = "".join(c for c in part.casefold() if c.isalnum())
                    positions.extend([i] * len(part))
                    output.append(part)
            text = "".join(output)
            self.pinyin = (text, positions, _index(text, 12, should_stop=self.should_stop))
        return self.pinyin

    def locate(self, words, after=-1):
        """Return [(text character, seconds)] from timed ASR words, or an empty list."""
        direct = self._locate(words, after, False)
        if direct or self.language != "zh":
            return direct
        try:
            return self._locate(words, after, True)
        except ImportError:  # a missing optional pinyin model never makes a guessed map
            return []

    def _locate(self, words, after, phonetic):
        from rapidfuzz.distance import Levenshtein
        size = 12 if phonetic else self.size
        chunks, times = [], []
        for word, start, end in words:
            if end <= start:
                continue
            token = normalize(word)
            if phonetic:
                token = normalize(_phonetic(token))
            chunks.append(token)
            times.extend(start + (end - start) * i / len(token) for i in range(len(token)))
        heard = "".join(chunks)
        if len(heard) < size * 2:
            return []
        if phonetic:
            book, positions, idx = self._pinyin_index()
        else:
            book, positions, idx = self.text, None, self.index
        offsets = [idx.get(heard[i:i + size]) for i in range(len(heard) - size + 1)]
        votes = [position - i for i, position in enumerate(offsets) if position is not None]
        if len(votes) < 2:
            return []
        midpoint = int(median(votes))
        width = max(8, len(heard) // 8)
        # The index stores every third position to bound memory. Check the winning
        # votes against all positions, including the two positions it skipped.
        verified = set()
        for i, position in enumerate(offsets):
            if position is None or abs(position - i - midpoint) > width:
                continue
            key = heard[i:i + size]
            if book.find(key) == position and book.find(key, position + 1) == -1:
                verified.add(key)
                if len(verified) >= 2:
                    break
        if len(verified) < 2:
            return []
        lo, hi = max(0, midpoint - width), min(len(book), midpoint + len(heard) + width)
        matches = [(lo + i + q, times[j + q])
                   for op, i, u, j, _ in Levenshtein.opcodes(book[lo:hi], heard) if op == "equal"
                   for q in range(u - i)]
        if len(matches) < max(size, .55 * len(heard)):
            return []
        if positions is not None:
            matches = [(positions[p], t) for p, t in matches]
        points = []
        for pos, t in matches:
            if pos <= after or (points and (pos <= points[-1][0] or t <= points[-1][1])):
                continue
            points.append((pos, t))
        return points if len(points) >= (4 if phonetic else size) else []


def speech_clock(pcms, sample_rate=16000, should_stop=None):
    """Build a 20 ms clock, streaming PCM in small blocks instead of loading a book."""
    import numpy as np
    width = sample_rate // 50
    chunks = []
    carry = np.empty(0, dtype=np.float32)
    for pcm in pcms:
        for start in range(0, len(pcm), width * 3000):
            _check(should_stop)
            block = np.asarray(pcm[start:start + width * 3000], dtype=np.float32)
            if len(carry):
                block = np.concatenate((carry, block))
            complete = len(block) // width * width
            carry = block[complete:].copy()
            block = block[:complete] / 32768
            if len(block):
                chunks.append(np.sqrt(np.mean(block.reshape(-1, width) ** 2, axis=1)))
    if not chunks:
        return np.array([0.]), np.array([0.])
    rms = np.concatenate(chunks)
    level = float(np.quantile(rms, .85))
    gate = max(.0002, level * .08)
    active = np.convolve((rms > gate).astype(np.float32), np.ones(7), mode="same") > 0
    # Only revisit gaps the original gate marked inactive for at least three
    # seconds. Short pauses keep the original mask, and each quiet-energy
    # window must fit entirely inside the long inactive gap.
    quiet_gate = max(.0002, level * .02)
    if len(rms) >= 150 and quiet_gate < gate:
        _check(should_stop)
        edges = np.diff(np.r_[True, active, True].astype(np.int8))
        starts, ends = np.flatnonzero(edges == -1), np.flatnonzero(edges == 1)
        window = np.ones(51, dtype=np.float32)
        for i, (start, end) in enumerate(zip(starts, ends)):
            if i % 1024 == 0:
                _check(should_stop)
            if end - start < 150:
                continue
            quiet = np.convolve((rms[start:end] > quiet_gate).astype(np.float32), window, mode="valid")
            active[start + 25:end - 25] |= quiet >= 20
    seconds = np.arange(len(active) + 1) / 50
    weighted = np.r_[0., np.cumsum(np.where(active, 1., .045)) / 50]
    return seconds, weighted


def increasing_anchors(clips):
    """The longest increasing chain of disjoint clip matches, in audio order.

    A spoken title or an ASR hallucination may match a later part of the ebook.
    It must not make every subsequent, correctly located clip disappear.
    """
    tails, last, previous = [], [], []
    for i, points in enumerate(clips):
        first, end = points[0][0], points[-1][0]
        position = bisect_left(tails, first)
        previous.append(last[position - 1] if position else None)
        if position == len(tails):
            tails.append(end)
            last.append(i)
        elif end < tails[position]:
            tails[position] = end
            last[position] = i
    if not last:
        return []
    chain, current = [], last[-1]
    while current is not None:
        chain.append(clips[current])
        current = previous[current]
    return list(reversed(chain))


def bridge_plausible(previous, current, language, clock):
    """Require nearby recognized speech to support both sides of an edition gap."""
    import numpy as np
    seconds, weighted = clock
    a, b = previous[-1], current[0]
    elapsed, dp = b[1] - a[1], b[0] - a[0]
    if not (0 < elapsed <= 60 and dp > 0):
        return False

    def speech_span(start, end):
        return float(np.interp(end, seconds, weighted) - np.interp(start, seconds, weighted))

    rates = []
    for clip in (previous, current):
        duration = clip[-1][1] - clip[0][1]
        speech = speech_span(clip[0][1], clip[-1][1])
        if duration >= .5 and speech >= .3:
            rates.append((clip[-1][0] - clip[0][0]) / speech)
    if not rates:
        return False
    typical = median(rates)
    dt = speech_span(a[1], b[1])
    if dt <= 0:
        return False
    rate = dp / dt
    low, high = (.3, 16) if language == "zh" else (1.5, 65)
    allowance = max(MAX_BRIDGE_EXTRA_CHARS[language], typical * MAX_BRIDGE_EXTRA_SECONDS)
    return (low <= rate <= high and .5 * typical <= rate <= MAX_BRIDGE_RATE_RATIO * typical
            and abs(dp - typical * dt) <= allowance)


def intervals(sentences, index, anchors, clock, tracks, should_stop=None):
    """Map only complete sentences bracketed by locally plausible, nearby anchors.

    Anchors are separate clips, each a list of (text position, book seconds).
    This prevents crossing a long unrecognized or different-edition passage.
    """
    import numpy as np
    seconds, weighted = clock
    groups = []
    previous = None
    for current in anchors:
        if len(current) < 2:
            continue
        if groups:
            if bridge_plausible(previous, current, index.language, clock):
                groups[-1].extend(current)
                previous = current
                continue
        groups.append(list(current))
        previous = current
    prepared = []
    for group in groups:
        positions, times = zip(*group)
        prepared.append((positions, np.interp(times, seconds, weighted)))
    ends = [positions[-1] for positions, _ in prepared]
    offsets = [row["offset"] for row in tracks]
    result = []
    for n, (sentence, (start, end)) in enumerate(zip(sentences, index.ranges)):
        if n % 1024 == 0:
            _check(should_stop)
        if end <= start:
            continue
        n = bisect_right(ends, start)
        # A sentence must fit in one reliable bridge, with no extrapolation.
        if n >= len(prepared):
            continue
        positions, values = prepared[n]
        if start < positions[0] or end > positions[-1]:
            continue
        mapped = np.interp([start, end], positions, values)
        t0, t1 = np.interp(mapped, weighted, seconds)
        track_index = bisect_right(offsets, t0) - 1
        if track_index < 0 or track_index >= len(tracks):
            continue
        track = tracks[track_index]
        local_start, local_end = t0 - track["offset"], t1 - track["offset"]
        if local_end > track["duration"] or local_end <= local_start:
            continue
        result.append({"paragraphId": sentence["id"], "section": sentence.get("section", 0),
                       "trackId": track["id"], "start": round(float(local_start), 4),
                       "end": round(float(local_end), 4), "confidence": .55})
    return result
