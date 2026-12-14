// Opens the computer's own "choose a folder / file" window and returns the full path the tester picked.
// A web page cannot learn full paths, but this server runs on the same computer, so it can open the window itself.
// On Windows it is the modern File Explorer style window (address bar, Quick access, search).
import { execFile } from "node:child_process";

const WAIT_MS = 5 * 60000; // the window stays open until the tester picks or cancels

// The modern Windows folder window (IFileOpenDialog with "pick folders"), opened in front of the browser.
const WINDOWS_FOLDER = String.raw`
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -AssemblyName System.Windows.Forms
Add-Type -Language CSharp -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class QaFolderPicker {
  [ComImport, Guid("DC1C5A9C-E88A-4dde-A5A1-60F82A20AEF7")] class FileOpenDialogCom {}
  [ComImport, Guid("43826D1E-E718-42EE-BC55-A1E261C37BFE"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IShellItem {
    void BindToHandler(IntPtr pbc, ref Guid bhid, ref Guid riid, out IntPtr ppv);
    void GetParent(out IShellItem parent);
    void GetDisplayName(uint sigdn, [MarshalAs(UnmanagedType.LPWStr)] out string name);
    void GetAttributes(uint mask, out uint attrs);
    void Compare(IShellItem other, uint hint, out int order);
  }
  [ComImport, Guid("42f85136-db7e-439c-85f1-e4075d135fc8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IFileOpenDialog {
    [PreserveSig] int Show(IntPtr parent);
    void SetFileTypes(uint count, IntPtr specs);
    void SetFileTypeIndex(uint index);
    void GetFileTypeIndex(out uint index);
    void Advise(IntPtr events, out uint cookie);
    void Unadvise(uint cookie);
    void SetOptions(uint options);
    void GetOptions(out uint options);
    void SetDefaultFolder(IShellItem item);
    void SetFolder(IShellItem item);
    void GetFolder(out IShellItem item);
    void GetCurrentSelection(out IShellItem item);
    void SetFileName([MarshalAs(UnmanagedType.LPWStr)] string name);
    void GetFileName([MarshalAs(UnmanagedType.LPWStr)] out string name);
    void SetTitle([MarshalAs(UnmanagedType.LPWStr)] string title);
    void SetOkButtonLabel([MarshalAs(UnmanagedType.LPWStr)] string label);
    void SetFileNameLabel([MarshalAs(UnmanagedType.LPWStr)] string label);
    void GetResult(out IShellItem item);
  }
  [DllImport("shell32.dll", CharSet = CharSet.Unicode, PreserveSig = false)]
  static extern void SHCreateItemFromParsingName(string path, IntPtr pbc, [MarshalAs(UnmanagedType.LPStruct)] Guid riid, out IShellItem item);
  public static string Pick(IntPtr owner, string title, string start, bool show) {
    var dialog = (IFileOpenDialog)new FileOpenDialogCom();
    uint options; dialog.GetOptions(out options);
    dialog.SetOptions(options | 0x20 | 0x40 | 0x800); // pick folders, file system only, path must exist
    dialog.SetTitle(title);
    dialog.SetOkButtonLabel("Select folder");
    if (!String.IsNullOrEmpty(start) && System.IO.Directory.Exists(start)) {
      try { IShellItem folder; SHCreateItemFromParsingName(start, IntPtr.Zero, typeof(IShellItem).GUID, out folder); dialog.SetFolder(folder); } catch {}
    }
    if (!show) return "";
    if (dialog.Show(owner) != 0) return ""; // cancelled
    IShellItem result; dialog.GetResult(out result);
    string path; result.GetDisplayName(0x80058000, out path); // the full file-system path
    return path;
  }
}
"@
$owner = New-Object System.Windows.Forms.Form -Property @{ TopMost = $true; ShowInTaskbar = $false; Opacity = 0; FormBorderStyle = 'None'; StartPosition = 'CenterScreen'; Width = 1; Height = 1 }
$owner.Show(); $owner.Activate()
try { $picked = [QaFolderPicker]::Pick($owner.Handle, 'Choose the project folder', $env:QA_PICK_START, $env:QA_PICK_DRY -ne '1') }
catch {
  # very old Windows: the classic tree window
  $d = New-Object System.Windows.Forms.FolderBrowserDialog; $d.Description = 'Choose the project folder'; $d.ShowNewFolderButton = $false
  if ($env:QA_PICK_START) { $d.SelectedPath = $env:QA_PICK_START }
  $picked = if ($env:QA_PICK_DRY -ne '1' -and $d.ShowDialog($owner) -eq 'OK') { $d.SelectedPath } else { '' }
}
$owner.Close()
[Console]::Out.Write($picked)
`;

// The Windows file window (already the modern style), for the settings file of the tests.
const WINDOWS_FILE = String.raw`
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -AssemblyName System.Windows.Forms
$owner = New-Object System.Windows.Forms.Form -Property @{ TopMost = $true; ShowInTaskbar = $false; Opacity = 0; FormBorderStyle = 'None'; StartPosition = 'CenterScreen'; Width = 1; Height = 1 }
$owner.Show(); $owner.Activate()
$d = New-Object System.Windows.Forms.OpenFileDialog
$d.Title = 'Choose the settings file for the tests'
$d.Filter = 'Settings files (.env, .env.test, .txt)|*.env;*.env.*;.env*;*.txt|All files|*.*'
$d.CheckFileExists = $true
if ($env:QA_PICK_START) { $d.InitialDirectory = $env:QA_PICK_START }
$picked = if ($env:QA_PICK_DRY -ne '1' -and $d.ShowDialog($owner) -eq 'OK') { $d.FileName } else { '' }
$owner.Close()
[Console]::Out.Write($picked)
`;

const encoded = script => Buffer.from(script, "utf16le").toString("base64");
let open = false;

/**
 * @param kind  "folder" or "file"
 * @param start a folder to open the window at (for example the one chosen last time)
 * @returns {Promise<{path: string|null, error?: string}>} path is null when the tester cancelled
 */
export function pickPath(kind = "folder", start = "", { dryRun = false } = {}) {
  if (open) return Promise.resolve({ path: null, error: "A selection window is already open. Look for it behind the browser." });
  const title = kind === "folder" ? "Choose the project folder" : "Choose the settings file for the tests";
  let cmd, args;
  if (process.platform === "win32") { cmd = "powershell.exe"; args = ["-NoProfile", "-NonInteractive", "-STA", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded(kind === "folder" ? WINDOWS_FOLDER : WINDOWS_FILE)]; }
  else if (process.platform === "darwin") { cmd = "osascript"; args = ["-e", `POSIX path of (choose ${kind === "folder" ? "folder" : "file"} with prompt "${title}")`]; }
  else { cmd = "zenity"; args = ["--file-selection", ...(kind === "folder" ? ["--directory"] : []), `--title=${title}`]; }
  open = true;
  // The start folder travels as an environment variable, never inside the script, so no path can change the script.
  const env = { ...process.env, QA_PICK_START: String(start || "").slice(0, 500), QA_PICK_DRY: dryRun ? "1" : "0" };
  return new Promise(resolve => {
    execFile(cmd, args, { timeout: WAIT_MS, windowsHide: true, encoding: "utf8", env }, (err, stdout, stderr) => {
      open = false;
      let picked = String(stdout || "").trim();
      if (picked.length > 3) picked = picked.replace(/[\\/]+$/, ""); // macOS adds a final "/"; keep "C:\" and "/" as they are
      if (picked) return resolve({ path: picked });
      if (err && err.code === "ENOENT") return resolve({ path: null, error: "This computer has no folder selection window available. Paste the path instead." });
      if (err && !err.killed && err.code !== 1) return resolve({ path: null, error: `The selection window could not be opened. Paste the path instead. (${String(stderr || err.message).trim().split("\n")[0].slice(0, 160)})` });
      resolve({ path: null }); // cancelled or timed out
    });
  });
}
