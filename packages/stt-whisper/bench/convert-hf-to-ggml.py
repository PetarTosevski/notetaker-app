"""Convert a Hugging Face Whisper fine-tune (safetensors) to a whisper.cpp ggml model.

A standard-library-only port of whisper.cpp's models/convert-h5-to-ggml.py
(same header, mel filters, vocabulary and tensor names), so it needs no
torch, transformers or numpy. Used to turn Macedonian fine-tunes such as
BuzzASR/macedonian into a model whisper-server can load.

    python3 convert-hf-to-ggml.py <hf-model-dir> <mel_filters.npz> <out.bin>

<hf-model-dir> holds config.json, vocab.json and model.safetensors.
<mel_filters.npz> is openai/whisper's whisper/assets/mel_filters.npz.
Output is f16 (small tensors f32), as the original script writes by default.
"""

import json
import mmap
import struct
import sys
import zipfile
from pathlib import Path

CONV_MAP = {
    "self_attn.k_proj": "attn.key",
    "self_attn.q_proj": "attn.query",
    "self_attn.v_proj": "attn.value",
    "self_attn.out_proj": "attn.out",
    "self_attn_layer_norm": "attn_ln",
    "encoder_attn.q_proj": "cross_attn.query",
    "encoder_attn.v_proj": "cross_attn.value",
    "encoder_attn.out_proj": "cross_attn.out",
    "encoder_attn_layer_norm": "cross_attn_ln",
    "fc1": "mlp.0",
    "fc2": "mlp.2",
    "final_layer_norm": "mlp_ln",
    "encoder.layer_norm.bias": "encoder.ln_post.bias",
    "encoder.layer_norm.weight": "encoder.ln_post.weight",
    "encoder.embed_positions.weight": "encoder.positional_embedding",
    "decoder.layer_norm.bias": "decoder.ln.bias",
    "decoder.layer_norm.weight": "decoder.ln.weight",
    "decoder.embed_positions.weight": "decoder.positional_embedding",
    "decoder.embed_tokens.weight": "decoder.token_embedding.weight",
}
F32_NAMES = {
    "encoder.conv1.bias",
    "encoder.conv2.bias",
    "encoder.positional_embedding",
    "decoder.positional_embedding",
}


def bytes_to_unicode():
    bs = list(range(ord("!"), ord("~") + 1)) + list(range(ord("¡"), ord("¬") + 1)) + list(range(ord("®"), ord("ÿ") + 1))
    cs = bs[:]
    n = 0
    for b in range(2**8):
        if b not in bs:
            bs.append(b)
            cs.append(2**8 + n)
            n += 1
    return dict(zip(bs, [chr(c) for c in cs]))


def read_npy(raw):
    """Returns (shape, little-endian float32 bytes) of a C-order <f4 .npy file."""
    if raw[:6] != b"\x93NUMPY":
        raise ValueError("not an .npy file")
    major = raw[6]
    if major == 1:
        hlen = struct.unpack("<H", raw[8:10])[0]
        start = 10
    else:
        hlen = struct.unpack("<I", raw[8:12])[0]
        start = 12
    header = raw[start : start + hlen].decode("latin1")
    if "'<f4'" not in header or "'fortran_order': False" not in header:
        raise ValueError(f"unsupported npy header {header}")
    shape = tuple(int(x) for x in header.split("'shape': (")[1].split(")")[0].split(",") if x.strip())
    return shape, raw[start + hlen :]


def ggml_name(src):
    """Maps a Hugging Face tensor name to its whisper.cpp name (None: skip)."""
    if src.startswith("model."):
        src = src[len("model.") :]
    if src == "proj_out.weight":
        return None  # tied to the token embedding; whisper.cpp doesn't read it
    nn = src.split(".")
    if nn[1] == "layers":
        nn[1] = "blocks"
        inner = ".".join(nn[3:-1])
        if inner == "encoder_attn.k_proj":
            mapped = "attn.key" if nn[0] == "encoder" else "cross_attn.key"
        else:
            mapped = CONV_MAP[inner]
        return ".".join(nn[:3] + [mapped] + nn[-1:])
    return CONV_MAP.get(src, src)


def main():
    if len(sys.argv) != 4:
        print(__doc__)
        sys.exit(2)
    dir_model, mel_path, out_path = Path(sys.argv[1]), Path(sys.argv[2]), Path(sys.argv[3])

    hparams = json.loads((dir_model / "config.json").read_text(encoding="utf8"))
    max_length = hparams.get("max_length")
    if not isinstance(max_length, int):
        max_length = hparams.get("max_target_positions", 448)
    tokens = json.loads((dir_model / "vocab.json").read_text(encoding="utf8"))
    n_mels = hparams["num_mel_bins"]

    with zipfile.ZipFile(mel_path) as z:
        mel_shape, mel_data = read_npy(z.read(f"mel_{n_mels}.npy"))

    with open(dir_model / "model.safetensors", "rb") as f:
        mm = mmap.mmap(f.fileno(), 0, access=mmap.ACCESS_READ)
    header_len = struct.unpack("<Q", mm[:8])[0]
    header = json.loads(mm[8 : 8 + header_len])
    base = 8 + header_len
    header.pop("__metadata__", None)

    out = open(out_path, "wb")
    w = lambda fmt, *v: out.write(struct.pack("<" + fmt, *v))
    w("i", 0x67676D6C)
    for v in (
        hparams["vocab_size"],
        hparams["max_source_positions"],
        hparams["d_model"],
        hparams["encoder_attention_heads"],
        hparams["encoder_layers"],
        max_length,
        hparams["d_model"],
        hparams["decoder_attention_heads"],
        hparams["decoder_layers"],
        n_mels,
        1,  # f16
    ):
        w("i", v)

    w("ii", mel_shape[0], mel_shape[1])
    out.write(mel_data[: mel_shape[0] * mel_shape[1] * 4])

    byte_decoder = {v: k for k, v in bytes_to_unicode().items()}
    w("i", len(tokens))
    for text, _ in sorted(tokens.items(), key=lambda kv: kv[1]):
        b = bytes(byte_decoder[c] for c in text)
        w("i", len(b))
        out.write(b)

    written = 0
    for src, info in header.items():
        name = ggml_name(src)
        if name is None:
            print("skip", src)
            continue
        if info["dtype"] != "F16":
            raise ValueError(f"{src}: expected F16, got {info['dtype']}")
        shape = [d for d in info["shape"] if d != 1]  # squeeze()
        begin, end = info["data_offsets"]
        raw = mm[base + begin : base + end]
        if name in ("encoder.conv1.bias", "encoder.conv2.bias"):
            shape = [shape[0], 1]
        n_dims = len(shape)
        to_f32 = n_dims < 2 or name in F32_NAMES
        if to_f32:
            count = len(raw) // 2
            raw = struct.pack(f"<{count}f", *struct.unpack(f"<{count}e", raw))
        name_b = name.encode("utf-8")
        w("iii", n_dims, len(name_b), 0 if to_f32 else 1)
        for i in range(n_dims):
            w("i", shape[n_dims - 1 - i])
        out.write(name_b)
        out.write(raw)
        written += 1

    out.close()
    print(f"wrote {written} tensors to {out_path}")


if __name__ == "__main__":
    main()
