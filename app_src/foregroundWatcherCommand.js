// How the Legacy panel starts its Windows watcher (foreground window and
// mouse side buttons, see utils.js). The script is a plain file next to the
// panel's data, started with -File: antivirus programs read it as it is,
// where a hidden PowerShell given a base64 -EncodedCommand is the pattern
// they block. The encoded command stays as the fallback for a folder that
// cannot be written or a machine whose policy refuses script files.
export const WATCHER_SCRIPT_NAME = "typer-foreground-watcher.ps1";
const BASE_ARGS = ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass"];

export const writeWatcherScript = (node, folder, script) => {
  try {
    const file = node.path.join(folder, WATCHER_SCRIPT_NAME);
    let existing = null;
    try { existing = node.fs.readFileSync(file, "utf8"); } catch (error) { /* Not written yet. */ }
    if (existing !== script) node.fs.writeFileSync(file, script, "utf8");
    return file;
  } catch (error) {
    return null;
  }
};

export const buildWatcherCommand = ({ node, folder, script, encode, allowFile = true }) => {
  const file = allowFile && node && folder ? writeWatcherScript(node, folder, script) : null;
  return {
    command: "powershell.exe",
    args: BASE_ARGS.concat(file ? ["-File", file] : ["-EncodedCommand", encode(script)]),
    usesFile: !!file,
  };
};
