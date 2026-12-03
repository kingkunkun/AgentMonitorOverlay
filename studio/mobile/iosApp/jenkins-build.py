"""Run the low Mac's isolated WorkStudio iOS job."""

import fcntl
import json
import os
from pathlib import Path
import re
import shutil
import signal
import subprocess
import tempfile
import time


SOURCE_REPOSITORY = "https://github.com/kingkunkun/AgentMonitorOverlay.git"
SOURCE_REF = "refs/heads/master"
CACHED_SOURCE_REF = "refs/remotes/github/master"
BUILD_PROCESS = re.compile(
    r"Unity.*(?:-batchmode|-executeMethod)|"
    r"(?:^|/)xcodebuild(?:\s|$).*(?:archive|build)|"
    r"(?:^|/)gradlew(?:\s|$).*(?:assemble|bundle|publish)|"
    r"[/ ]build-low-mac\.sh(?:\s|$)",
    re.IGNORECASE,
)


def fetch_mobile_source(repository, archive):
    git_env = {
        **os.environ,
        "GIT_CONFIG_NOSYSTEM": "1",
        "GIT_CONFIG_GLOBAL": os.devnull,
        "GIT_TERMINAL_PROMPT": "0",
    }
    git_env.pop("GIT_ASKPASS", None)
    if not repository.exists():
        subprocess.run(["git", "init", "--bare", "--quiet", str(repository)], env=git_env, check=True)

    git = ["git", f"--git-dir={repository}", "-c", "credential.helper="]
    subprocess.run(
        [*git, "fetch", "--no-tags", "--depth=1", SOURCE_REPOSITORY, f"+{SOURCE_REF}:{CACHED_SOURCE_REF}"],
        env=git_env,
        check=True,
        timeout=180,
    )
    commit = subprocess.check_output(
        [*git, "rev-parse", "--verify", "FETCH_HEAD^{commit}"],
        env=git_env,
        text=True,
    ).strip()
    print(f"Source: {SOURCE_REPOSITORY} {SOURCE_REF} {commit}", flush=True)
    subprocess.run(
        [*git, "archive", f"--output={archive}", commit, "studio/mobile"],
        env=git_env,
        check=True,
    )
    return {"sourceRepository": SOURCE_REPOSITORY, "sourceRef": SOURCE_REF, "sourceCommit": commit}


def other_build_running(own_group=None):
    processes = subprocess.check_output(["ps", "-axww", "-o", "pgid=,command="], text=True)
    for line in processes.splitlines():
        group, _, command = line.strip().partition(" ")
        if group.isdigit() and int(group) != own_group and BUILD_PROCESS.search(command.lstrip()):
            return True
    return False


def stop_build(process):
    try:
        os.killpg(process.pid, signal.SIGTERM)
    except ProcessLookupError:
        return
    try:
        process.wait(timeout=10)
    except subprocess.TimeoutExpired:
        os.killpg(process.pid, signal.SIGKILL)
        process.wait()


def run_build(mobile, version, build, root, env):
    builder = Path(__file__).with_name("build-low-mac.sh")
    logs = root / "logs" / f"{version}-{build}"
    process = subprocess.Popen(
        ["nice", "-n", "12", "bash", str(builder), str(mobile), version, str(build)],
        env=env,
        start_new_session=True,
    )
    try:
        while process.poll() is None:
            # Once export starts, signing and upload can finish without competing for compiler resources.
            if not (logs / "05-export.log").exists() and other_build_running(process.pid):
                raise SystemExit("Another project started building. WorkStudio yielded the machine.")
            time.sleep(3)
        if process.returncode:
            raise SystemExit(process.returncode)
    finally:
        if process.poll() is None:
            stop_build(process)


def main():
    version = os.environ["VERSION"]
    if not re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+", version):
        raise SystemExit("VERSION must have three numeric parts.")

    legacy = Path.home() / "workstudio-build"
    root = legacy / "jenkins"
    root.mkdir(mode=0o700, parents=True, exist_ok=True)
    workspace = Path(os.environ["WORKSPACE"]).resolve(strict=True)
    with (root / "build.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        if other_build_running():
            raise SystemExit("Another packaging job is active. WorkStudio did not start.")
        sequence = root / "build-number"
        past_builds = [
            int(path.name.rsplit("-", 1)[1])
            for path in (legacy / "runs").glob("*-*")
            if path.is_dir() and path.name.rsplit("-", 1)[1].isdigit()
        ]
        last = int(sequence.read_text()) if sequence.exists() else 0
        build = max([last, *past_builds]) + 1
        staged_sequence = sequence.with_suffix(".tmp")
        staged_sequence.write_text(f"{build}\n")
        staged_sequence.replace(sequence)

        with tempfile.TemporaryDirectory(prefix="source-", dir=workspace) as temporary:
            source = Path(temporary)
            archive = source / "mobile.tar"
            source_receipt = fetch_mobile_source(root / "github.git", archive)
            subprocess.run(["tar", "-xf", str(archive), "-C", str(source)], check=True)
            mobile = source / "studio" / "mobile"
            temporary_files = source / "tmp"
            temporary_files.mkdir()
            env = {
                **os.environ,
                "WORKSTUDIO_BUILD_ROOT": str(root),
                "GRADLE_USER_HOME": str(root / "gradle"),
                "KONAN_DATA_DIR": str(root / "konan"),
                "TMPDIR": str(temporary_files),
            }
            run_build(mobile, version, build, root, env)

        receipt = root / "runs" / f"{version}-{build}" / "build.json"
        result = json.loads(receipt.read_text())
        if not result.get("uploaded"):
            raise SystemExit("IPA built, but TestFlight upload did not complete.")
        artifacts = workspace / "artifacts"
        if artifacts.is_symlink():
            raise SystemExit("The Jenkins artifact directory must be inside the workspace.")
        artifacts.mkdir(exist_ok=True)
        for old_ipa in artifacts.glob("AgentGlass-iOS-*.ipa"):
            old_ipa.unlink()
        shutil.copy2(result["ipa"], artifacts / f"AgentGlass-iOS-{version}-{build}.ipa")
        (artifacts / "build.json").write_text(
            json.dumps({**result, **source_receipt}, indent=2) + "\n", encoding="utf-8"
        )
        print(f"TestFlight accepted WorkStudio iOS {version} ({build}).", flush=True)


if __name__ == "__main__":
    def interrupted(_signum, _frame):
        raise SystemExit("Jenkins cancelled the WorkStudio build.")

    signal.signal(signal.SIGTERM, interrupted)
    main()
