#!/usr/bin/env python3
"""Reject private signing material in the exact source list before archiving."""
import os
import re
import stat
import sys

EXTENSION = re.compile(rb"\.(?:pem|key|p12|pfx|pkcs12|jks|keystore|pk8|der|crt|cer|cert|p7b|p7c|p7m|asc|gpg|jceks|bks|sks|uber|p8|kdb|kdbx|mobileprovision)$", re.I)
NAME = re.compile(rb"^(?:(?:signing|keystore|key)\.properties|id_(?:rsa|dsa|ecdsa|ed25519)(?:\..*)?|(?:keypass|storepass|keypassword|storepassword)(?:\..*)?|\.npmrc|\.env(?:\.(?!example$|sample$).*)?)$", re.I)
CREDENTIAL_BASENAME = re.compile(rb"^(?:passwords?|passphrases?|passwd|passcode|pwd|credentials?)(?:\..*)?$", re.I)
PRIVATE_DIR = re.compile(rb"^\.(?:ssh|gnupg|android)$", re.I)
SIGNING_NAME = re.compile(rb"(?:^|[-_.])(?:keystore|private[-_.]?key|signing[-_.]?(?:secrets?|credentials?|config|keys?)|secrets?[-_.]?signing)(?:[-_.]|$)", re.I)
COMPOUND_CREDENTIAL = re.compile(rb"(?:^|[-_.])(?:signing|keystore|key)(?:password|passphrase|passwd|passcode|pwd|credential|secret|token)", re.I)
KEY_CREDENTIAL = re.compile(rb"(?:^|[-_.])(?:keypass|storepass|keypassword|storepassword)(?:[-_.]|$)", re.I)
SIGNING_WORDS = {b"signing", b"keystore", b"key", b"keys"}
CREDENTIAL_WORDS = {b"password", b"passwords", b"passphrase", b"passphrases", b"passwd", b"passcode", b"pwd",
                    b"credential", b"credentials", b"secret", b"secrets", b"token", b"tokens", b"pin",
                    b"keypass", b"storepass", b"keypassword", b"storepassword"}


def validate(root, source_list):
    names = open(source_list, "rb").read().split(b"\0")
    if not names or names.pop() != b"" or not names or len(names) != len(set(names)):
        raise ValueError("Invalid indexed source list")
    root = os.fsencode(root)
    for name in names:
        parts = name.split(b"/")
        if any(part in (b"", b".", b"..") or PRIVATE_DIR.fullmatch(part) for part in parts):
            raise ValueError("Indexed source includes private signing material")
        words = [word for word in re.split(rb"[-_./\s]+", name.lower()) if word]
        signing = any(word in SIGNING_WORDS for word in words) or any(
            word == b"sign" and (index + 1 == len(words) or words[index + 1] not in (b"in", b"on"))
            for index, word in enumerate(words)
        )
        sign_in = any(word == b"sign" and index + 1 < len(words) and words[index + 1] in (b"in", b"on")
                      for index, word in enumerate(words))
        credential = signing and any(word in CREDENTIAL_WORDS for word in words)
        bare_credential = CREDENTIAL_BASENAME.fullmatch(parts[-1]) and not (sign_in and not signing)
        if NAME.fullmatch(parts[-1]) or bare_credential or EXTENSION.search(parts[-1]) or any(SIGNING_NAME.search(part) or COMPOUND_CREDENTIAL.search(part) or KEY_CREDENTIAL.search(part) for part in parts) or credential:
            raise ValueError("Indexed source includes private signing material")
        for index in range(1, len(parts)):
            parent = os.lstat(os.path.join(root, *parts[:index]))
            if not stat.S_ISDIR(parent.st_mode):
                raise ValueError("Indexed source contains a linked or non-directory parent")
        info = os.lstat(os.path.join(root, name))
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
            raise ValueError("Indexed source must contain ordinary unlinked files")


if __name__ == "__main__":
    try:
        if len(sys.argv) != 3:
            raise ValueError("Expected a source root and indexed list")
        validate(sys.argv[1], sys.argv[2])
    except (OSError, ValueError) as error:
        print(str(error) if isinstance(error, ValueError) else "Could not inspect the indexed source list", file=sys.stderr)
        sys.exit(1)
