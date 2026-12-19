"""Install the loopback service in the current user's login domain."""
import os
import plistlib
import shutil
import subprocess
from pathlib import Path

home = Path.home()
root = home / ".manas-mlx"
label = "com.collindjohnson.manas-mlx"
plist = home / "Library/LaunchAgents" / (label + ".plist")
domain = f"gui/{os.getuid()}"
for name in ("model_slot.py", "server.py", "start.py"):
    shutil.copyfile(Path(__file__).with_name(name), root / name)
plist.write_bytes(plistlib.dumps(dict(
    Label=label, RunAtLoad=True, KeepAlive=True, ThrottleInterval=30,
    ProgramArguments=[str(root / "bin/python"), "-u", str(root / "start.py")],
    StandardOutPath=str(root / "service.log"), StandardErrorPath=str(root / "error.log"),
    EnvironmentVariables={"HF_HUB_DISABLE_XET":"1", "HF_HUB_DOWNLOAD_TIMEOUT":"120"},
)))
subprocess.run(["plutil", "-lint", plist], check=True)
if subprocess.run(["launchctl", "print", domain+"/"+label], stdout=subprocess.DEVNULL,
                  stderr=subprocess.DEVNULL).returncode == 0:
    subprocess.run(["launchctl", "bootout", domain+"/"+label], check=True)
subprocess.run(["launchctl", "bootstrap", domain, plist], check=True)
