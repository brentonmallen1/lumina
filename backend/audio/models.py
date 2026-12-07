"""
Audio enhancement model management.

Provides:
  get_model_status()  — check package installation and weight availability
  download_model()    — trigger weight download (blocks until complete)
"""

import importlib.util
import logging
import os
import shutil
from pathlib import Path

logger = logging.getLogger(__name__)

# ClearVoice models Lumina uses, by task.
CLEARVOICE_MODELS = {
    "speech_enhancement":      "MossFormer2_SE_48K",
    "speech_separation":       "MossFormer2_SS_16K",
    "speech_super_resolution": "MossFormer2_SR_48K",
}


def _pkg(name: str) -> bool:
    return importlib.util.find_spec(name) is not None


# ── ClearVoice weight location ────────────────────────────────────────────────
# ClearVoice hardcodes checkpoint_dir as "checkpoints/<model>", relative to the
# process's working directory. In Docker that is /app, inside the container,
# so the weights were lost (and re-downloaded) every time the container was
# recreated. We point it at CLEARVOICE_HOME (/models/clearvoice in Docker).

def clearvoice_home() -> Path:
    return Path(os.environ.get("CLEARVOICE_HOME", Path.cwd() / "checkpoints"))


def _clearvoice_weights_present(model_name: str) -> bool:
    d = clearvoice_home() / model_name
    return (d / "last_best_checkpoint").exists()


def _migrate_legacy_clearvoice(model_name: str) -> None:
    """Move weights from the old cwd-relative location, if any, to CLEARVOICE_HOME."""
    legacy = Path.cwd() / "checkpoints" / model_name
    target = clearvoice_home() / model_name
    if legacy.resolve() == target.resolve() or not legacy.is_dir() or target.exists():
        return
    target.parent.mkdir(parents=True, exist_ok=True)
    logger.info("Moving ClearVoice weights %s -> %s", legacy, target)
    shutil.move(str(legacy), str(target))


_clearvoice_patched = False


def _patch_clearvoice() -> None:
    """Rewrite ClearVoice's checkpoint_dir to an absolute path under CLEARVOICE_HOME."""
    global _clearvoice_patched
    if _clearvoice_patched:
        return
    from clearvoice import network_wrapper  # the class (the package re-exports it)

    patched = 0
    for name in ("load_args_se", "load_args_ss", "load_args_sr", "load_args_tse"):
        orig = getattr(network_wrapper, name, None)
        if orig is None:
            continue

        def wrapped(self, _orig=orig):
            _orig(self)
            model = Path(self.args.checkpoint_dir).name
            self.args.checkpoint_dir = str(clearvoice_home() / model)

        setattr(network_wrapper, name, wrapped)
        patched += 1
    if not patched:
        logger.warning("ClearVoice internals changed; weights will download to ./checkpoints")
    _clearvoice_patched = True


def make_clearvoice(task: str):
    """Construct a ClearVoice for `task`, keeping its weights in CLEARVOICE_HOME."""
    try:
        from clearvoice import ClearVoice
    except ImportError:
        raise RuntimeError("clearvoice package not installed. Install with: uv add clearvoice")
    model = CLEARVOICE_MODELS[task]
    _patch_clearvoice()
    _migrate_legacy_clearvoice(model)
    clearvoice_home().mkdir(parents=True, exist_ok=True)
    return ClearVoice(task=task, model_names=[model])


def _demucs_weights_present() -> bool:
    """htdemucs is fetched via torch.hub into $TORCH_HOME/hub/checkpoints."""
    torch_home = Path(os.environ.get("TORCH_HOME", Path.home() / ".cache" / "torch"))
    return any((torch_home / "hub" / "checkpoints").glob("955717e8-*.th"))


# ── Public API ────────────────────────────────────────────────────────────────

def get_model_status() -> dict[str, dict[str, bool]]:
    """
    Return package and weight availability for each enhancement model.

    Shape: { "clearvoice": {"package": bool, "weights": bool}, ... }
    """
    demucs_pkg     = _pkg("demucs")
    clearvoice_pkg = _pkg("clearvoice")

    return {
        "demucs": {
            "package": demucs_pkg,
            "weights": _demucs_weights_present() if demucs_pkg else False,
        },
        "clearvoice": {
            "package": clearvoice_pkg,
            "weights": clearvoice_pkg and all(
                _clearvoice_weights_present(m) for m in CLEARVOICE_MODELS.values()
            ),
        },
    }


def download_model(name: str) -> None:
    """
    Trigger weight download for the named model. Blocks until complete.
    Relies on model packages downloading to HF_HOME on first use.
    """
    if name == "demucs":
        if not _pkg("demucs"):
            raise RuntimeError("demucs package not installed.")
        from demucs.pretrained import get_model
        get_model("htdemucs")  # downloads htdemucs weights if not cached

    elif name == "clearvoice":
        if not _pkg("clearvoice"):
            raise RuntimeError("clearvoice package not installed.")
        # Instantiating each model triggers weight download
        for task in CLEARVOICE_MODELS:
            make_clearvoice(task)

    else:
        raise ValueError(f"Unknown model: {name!r}")
