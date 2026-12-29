# Installs the Herdr app on Windows, and herdr-core if there's none yet:
#
#   powershell -c "irm https://releases.herdr.dev/app/install.ps1 | iex"
#
# The app into %LOCALAPPDATA%\Programs\herdr-app (added to your PATH for
# `herdr-app`), Herdr in the Start menu. The core, with its own installer,
# only if none is there yet; the app keeps it current after that. Running it
# again updates the app (an open one keeps running until it quits). No admin
# needed. HERDR_RELEASES_URL points elsewhere (tests).

# Its own scope: under `irm | iex` it would otherwise set the caller's variables.
& {
$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"

# throw, not exit: under `irm | iex`, exit would close the person's window.
function Fail($why) { throw "herdr: $why" }

# Herdr tells Windows it is "dev.herdr.app" (src/main.rs, set_app_identity) so
# toasts and the taskbar group under that ID. A shortcut without it resolves
# to the exe path instead, and a pinned Herdr plus a running one turn into two
# taskbar buttons.
function Initialize-HerdrShortcut {
    if ("HerdrShortcut" -as [type]) { return }
    Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;

public static class HerdrShortcut {
    [ComImport, Guid("886d8eeb-8cf2-4446-8d02-cdba1dbdcf99"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IPropertyStore {
        void GetCount(out uint count);
        void GetAt(uint index, out PROPERTYKEY key);
        void GetValue(ref PROPERTYKEY key, out PROPVARIANT value);
        void SetValue(ref PROPERTYKEY key, ref PROPVARIANT value);
        void Commit();
    }

    [StructLayout(LayoutKind.Sequential, Pack = 4)]
    struct PROPERTYKEY { public Guid format; public uint id; }

    [StructLayout(LayoutKind.Sequential, Pack = 4)]
    struct PROPVARIANT { public ushort type; public ushort reserved1, reserved2, reserved3; public IntPtr value; public IntPtr value2; }

    [DllImport("shell32.dll", CharSet = CharSet.Unicode, PreserveSig = false)]
    static extern void SHGetPropertyStoreFromParsingName(string path, IntPtr bindContext, uint flags, ref Guid iid, out IPropertyStore store);

    [DllImport("ole32.dll")]
    static extern int PropVariantClear(ref PROPVARIANT value);

    public static void SetAppId(string path, string appId) {
        Guid iid = new Guid("886d8eeb-8cf2-4446-8d02-cdba1dbdcf99");
        IPropertyStore store;
        SHGetPropertyStoreFromParsingName(path, IntPtr.Zero, 2, ref iid, out store);
        try {
            PROPERTYKEY key = new PROPERTYKEY();
            key.format = new Guid("9F4C2855-9F79-4B39-A8D0-E1D42DE1D5F3");
            key.id = 5;
            PROPVARIANT value = new PROPVARIANT();
            value.type = 31;
            value.value = Marshal.StringToCoTaskMemUni(appId);
            try {
                store.SetValue(ref key, ref value);
                store.Commit();
            } finally {
                Marshal.FreeCoTaskMem(value.value);
            }
        } finally {
            Marshal.ReleaseComObject(store);
        }
    }

    public static string GetAppId(string path) {
        Guid iid = new Guid("886d8eeb-8cf2-4446-8d02-cdba1dbdcf99");
        IPropertyStore store;
        SHGetPropertyStoreFromParsingName(path, IntPtr.Zero, 0, ref iid, out store);
        try {
            PROPERTYKEY key = new PROPERTYKEY();
            key.format = new Guid("9F4C2855-9F79-4B39-A8D0-E1D42DE1D5F3");
            key.id = 5;
            PROPVARIANT value;
            store.GetValue(ref key, out value);
            try {
                return value.type == 31 && value.value != IntPtr.Zero ? Marshal.PtrToStringUni(value.value) : "";
            } finally {
                PropVariantClear(ref value);
            }
        } finally {
            Marshal.ReleaseComObject(store);
        }
    }

    static string PinnedShortcutName(byte[] rec) {
        string ansi, longName;
        int p, cb, blockRel;
        if (!FindFileItem(rec, out p, out cb, out ansi, out longName, out blockRel)) return null;
        return longName ?? ansi;
    }

    // Reads the file entry item (type 0x32) of a pinned record: its primary
    // ANSI name and the UTF-16 long name in its 0xBEEF0004 block, if any.
    static bool FindFileItem(byte[] rec, out int p, out int cb, out string ansi, out string longName, out int blockRel) {
        p = 5; cb = 0; ansi = null; longName = null; blockRel = 0;
        while (p + 2 <= rec.Length) {
            int size = BitConverter.ToUInt16(rec, p);
            if (size == 0) break;
            if (size < 16 || p + size > rec.Length) return false;
            if (rec[p + 2] == 0x32) {
                cb = size;
                int len = 0;
                while (p + 14 + len < p + cb && rec[p + 14 + len] != 0) len++;
                ansi = Encoding.ASCII.GetString(rec, p + 14, len);
                int b = 14 + len + 1;
                if ((b & 1) != 0) b++;
                blockRel = b;
                while (b < cb) {
                    if (b + 8 > cb) return false;
                    int bsize = BitConverter.ToUInt16(rec, p + b);
                    if (bsize < 8 || b + bsize > cb) return false;
                    if (BitConverter.ToUInt32(rec, p + b + 4) == 0xBEEF0004) {
                        if (bsize < 48) return false;
                        int longLen = bsize - 46 - 2;
                        if (longLen < 2 || (longLen & 1) != 0) return false;
                        longName = Encoding.Unicode.GetString(rec, p + b + 46, longLen).TrimEnd('\0');
                    }
                    b += bsize;
                }
                return true;
            }
            p += size;
        }
        return false;
    }

    // A second pin of the same app: Explorer names it "<base> (2).lnk" and so on.
    static bool IsNumberedCopy(string name, string baseName) {
        if (!name.StartsWith(baseName + " (", StringComparison.OrdinalIgnoreCase)) return false;
        if (!name.EndsWith(").lnk", StringComparison.OrdinalIgnoreCase)) return false;
        int n = name.Length - (baseName.Length + 2) - 5;
        if (n <= 0) return false;
        for (int i = baseName.Length + 2; i < baseName.Length + 2 + n; i++)
            if (name[i] < '0' || name[i] > '9') return false;
        return true;
    }

    // Rewrites one pinned record's shortcut file name in both its primary ANSI
    // name and its UTF-16 long name, keeping every enclosing size in step.
    static byte[] RenameInRecord(byte[] rec, string oldName, string newName) {
        string ansi, longName; int p, cb, blockRel;
        if (!FindFileItem(rec, out p, out cb, out ansi, out longName, out blockRel)) return null;
        if (!string.Equals(longName ?? ansi, oldName, StringComparison.OrdinalIgnoreCase)) return null;
        byte[] newAnsi = Encoding.ASCII.GetBytes(newName + "\0");
        int newBlockRel = 14 + newAnsi.Length;
        if ((newBlockRel & 1) != 0) newBlockRel++;
        var blocks = new List<byte>();
        int b = blockRel;
        while (b < cb) {
            int bsize = BitConverter.ToUInt16(rec, p + b);
            if (BitConverter.ToUInt32(rec, p + b + 4) == 0xBEEF0004) {
                byte[] newLong = Encoding.Unicode.GetBytes(newName + "\0");
                var nb = new byte[46 + newLong.Length + 2];
                Array.Copy(rec, p + b, nb, 0, 46);
                Array.Copy(newLong, 0, nb, 46, newLong.Length);
                int trailer = 4 + newLong.Length;
                nb[nb.Length - 2] = (byte)(trailer & 0xFF);
                nb[nb.Length - 1] = (byte)(trailer >> 8);
                nb[0] = (byte)(nb.Length & 0xFF);
                nb[1] = (byte)(nb.Length >> 8);
                blocks.AddRange(nb);
            } else {
                for (int i = 0; i < bsize; i++) blocks.Add(rec[p + b + i]);
            }
            b += bsize;
        }
        int newItemLen = newBlockRel + blocks.Count;
        if (newItemLen > 0xFFFF) return null;
        var item = new byte[newItemLen];
        Array.Copy(rec, p, item, 0, 14);
        item[0] = (byte)(newItemLen & 0xFF);
        item[1] = (byte)(newItemLen >> 8);
        Array.Copy(newAnsi, 0, item, 14, newAnsi.Length);
        blocks.CopyTo(item, newBlockRel);
        int newDataLen = (p - 5) + item.Length + (rec.Length - (p + cb));
        var outRec = new byte[5 + newDataLen];
        Array.Copy(rec, 0, outRec, 0, 5);
        outRec[1] = (byte)(newDataLen & 0xFF);
        outRec[2] = (byte)((newDataLen >> 8) & 0xFF);
        outRec[3] = (byte)((newDataLen >> 16) & 0xFF);
        outRec[4] = (byte)((newDataLen >> 24) & 0xFF);
        Array.Copy(rec, 5, outRec, 5, p - 5);
        Array.Copy(item, 0, outRec, p, item.Length);
        Array.Copy(rec, p + cb, outRec, p + item.Length, rec.Length - (p + cb));
        return outRec;
    }

    // Explorer stores each pinned shortcut in Taskband\Favorites as a record
    // holding the .lnk's name in the pinned folder. Pinning Herdr again while
    // a stale Herdr.lnk sits there makes Explorer name the copy "Herdr (2).lnk",
    // and the taskbar then shows "Herdr (2)". This turns the first
    // "Herdr (N).lnk" entry into "Herdr.lnk" and drops any other Herdr entry.
    // Returns the new blob and the old name, or null when nothing needs repair.
    public static byte[] RepairPinnedShortcut(byte[] blob, string canonicalName, out string renamedFrom) {
        renamedFrom = null;
        if (blob == null || blob.Length < 5) return null;
        var records = new List<byte[]>();
        int off = 0;
        while (off + 5 <= blob.Length) {
            int size = BitConverter.ToInt32(blob, off + 1);
            if (size < 4 || off + 5 + size > blob.Length) return null;
            var rec = new byte[size + 5];
            Array.Copy(blob, off, rec, 0, rec.Length);
            records.Add(rec);
            off += rec.Length;
        }
        string baseName = canonicalName.EndsWith(".lnk", StringComparison.OrdinalIgnoreCase)
            ? canonicalName.Substring(0, canonicalName.Length - 4) : canonicalName;
        var kept = new List<byte[]>();
        foreach (var rec in records) {
            string name = PinnedShortcutName(rec);
            bool canonical = name != null && string.Equals(name, canonicalName, StringComparison.OrdinalIgnoreCase);
            bool numbered = name != null && IsNumberedCopy(name, baseName);
            if (!canonical && !numbered) { kept.Add(rec); continue; }
            if (numbered && renamedFrom == null) {
                byte[] patched = RenameInRecord(rec, name, canonicalName);
                if (patched == null) return null;
                renamedFrom = name;
                kept.Add(patched);
            }
        }
        if (renamedFrom == null) return null;
        int total = blob.Length - off;
        foreach (var r in kept) total += r.Length;
        var result = new byte[total];
        int pos = 0;
        foreach (var r in kept) { Array.Copy(r, 0, result, pos, r.Length); pos += r.Length; }
        Array.Copy(blob, off, result, pos, blob.Length - off);
        return result;
    }

    // The .lnk file names the pinned list (Taskband\Favorites) refers to.
    public static string[] PinnedShortcutNames(byte[] blob) {
        var names = new List<string>();
        if (blob == null) return names.ToArray();
        int off = 0;
        while (off + 5 <= blob.Length) {
            int size = BitConverter.ToInt32(blob, off + 1);
            if (size < 4 || off + 5 + size > blob.Length) break;
            var rec = new byte[size + 5];
            Array.Copy(blob, off, rec, 0, rec.Length);
            string name = PinnedShortcutName(rec);
            if (name != null) names.Add(name);
            off += rec.Length;
        }
        return names.ToArray();
    }
}
'@
}

function Set-HerdrShortcutAppId($Path) {
    Initialize-HerdrShortcut
    [HerdrShortcut]::SetAppId($Path, "dev.herdr.app")
}

function New-HerdrShortcut($Path, $Exe) {
    $link = (New-Object -ComObject WScript.Shell).CreateShortcut($Path)
    $link.TargetPath = $Exe
    $link.WorkingDirectory = $env:USERPROFILE
    $link.Description = "Terminals and coding agents that keep running"
    $link.Save()
    Set-HerdrShortcutAppId $Path
}

# The taskbar pins Herdr through a .lnk in the pinned folder and shows the
# name Explorer gave that file. Pinning again while a stale Herdr.lnk is
# still there makes Explorer call the new copy "Herdr (2).lnk", and the
# taskbar then reads "Herdr (2)". Repair the pinned list (and rename the
# file to match, since Explorer keeps the name inside the pin), then make
# sure the pinned shortcut carries Herdr's AppUserModelID. Explorer picks
# the change up on its next start.
function Repair-HerdrPinnedShortcut($PinnedDir, $Taskband) {
    Initialize-HerdrShortcut
    $pinnedDir = if ($PinnedDir) { $PinnedDir } else { Join-Path ([Environment]::GetFolderPath("ApplicationData")) "Microsoft\Internet Explorer\Quick Launch\User Pinned\TaskBar" }
    $taskband = if ($Taskband) { $Taskband } else { "HKCU:\Software\Microsoft\Windows\CurrentVersion\Explorer\Taskband" }
    $canonical = Join-Path $pinnedDir "Herdr.lnk"
    $blob = $null
    try { $blob = [byte[]](Get-ItemProperty -LiteralPath $taskband -Name Favorites -ErrorAction Stop).Favorites } catch { }
    if ($blob) {
        $renamedFrom = $null
        $repaired = [HerdrShortcut]::RepairPinnedShortcut($blob, "Herdr.lnk", [ref]$renamedFrom)
        if ($repaired -and $renamedFrom) {
            $from = Join-Path $pinnedDir $renamedFrom
            if (Test-Path -LiteralPath $from) {
                # The pinned list now names Herdr.lnk only; other Herdr copies
                # in the folder are stale (the old pin, or further duplicates).
                Get-ChildItem -LiteralPath $pinnedDir -Filter "Herdr*.lnk" |
                    Where-Object { $_.Name -ine $renamedFrom } |
                    Remove-Item -Force -ErrorAction SilentlyContinue
                Rename-Item -LiteralPath $from -NewName "Herdr.lnk"
                Set-ItemProperty -LiteralPath $taskband -Name Favorites -Value $repaired -Type Binary
                try {
                    $changes = [int](Get-ItemProperty -LiteralPath $taskband -Name FavoritesChanges -ErrorAction Stop).FavoritesChanges
                    Set-ItemProperty -LiteralPath $taskband -Name FavoritesChanges -Value ($changes + 1) -Type DWord
                } catch { }
            }
        }
        # Drop stray Herdr copies the pinned list does not refer to, so the
        # next pin does not collide with one and turn into "Herdr (2).lnk".
        $namesBlob = if ($repaired) { $repaired } else { $blob }
        $pinnedNames = [HerdrShortcut]::PinnedShortcutNames($namesBlob)
        Get-ChildItem -LiteralPath $pinnedDir -Filter "Herdr*.lnk" -ErrorAction SilentlyContinue |
            Where-Object { $pinnedNames -notcontains $_.Name } |
            Remove-Item -Force -ErrorAction SilentlyContinue
    }
    if (Test-Path -LiteralPath $canonical) { Set-HerdrShortcutAppId $canonical }
}

$releases = if ($env:HERDR_RELEASES_URL) { $env:HERDR_RELEASES_URL.TrimEnd("/") } else { "https://releases.herdr.dev" }
$dir = Join-Path $env:LOCALAPPDATA "Programs\herdr-app"
$arch = if ($env:PROCESSOR_ARCHITEW6432) { $env:PROCESSOR_ARCHITEW6432 } else { $env:PROCESSOR_ARCHITECTURE }
if ($arch -ne "AMD64") { Fail "no build for $arch Windows yet (x64 only)" }
$target = "windows-x86_64"
# Windows' own tar: Git Bash's, often first on PATH, takes C:\ for a remote host.
$tar = Join-Path $env:SystemRoot "System32\tar.exe"
if (-not (Get-Command curl.exe -ErrorAction SilentlyContinue) -or -not (Test-Path $tar)) {
    Fail "needs curl.exe and tar.exe (Windows 10 1803 or newer)"
}

$tmp = Join-Path ([IO.Path]::GetTempPath()) "herdr-install-$PID"
New-Item -ItemType Directory -Force $tmp | Out-Null
try {
    curl.exe -fsSL "$releases/app/latest.json" -o "$tmp\latest.json"
    if ($LASTEXITCODE) { Fail "cannot reach $releases" }
    $m = Get-Content -Raw "$tmp\latest.json" | ConvertFrom-Json
    $t = $m.targets.$target
    if (-not $t.url -or -not $t.sha256) { Fail "no build for $target yet" }

    # Tells the release server's download counter a new install from a
    # reinstall; the file is the same either way. Only plain URLs on the
    # release server in use are marked: one with a query or fragment (a
    # mirror's signed URL) is fetched exactly as the manifest gives it.
    $src = if (Test-Path $dir) { "reinstall" } else { "install" }
    $plain = $t.url.StartsWith("$releases/", [StringComparison]::Ordinal) -and $t.url.IndexOfAny([char[]]"?#") -lt 0
    $download = if ($plain) { "$($t.url)?src=$src" } else { $t.url }

    Write-Host "Installing Herdr $($m.version) for $target..."
    curl.exe -fsSL $download -o "$tmp\app.tar.gz"
    if ($LASTEXITCODE) { Fail "download failed: $($t.url)" }
    # .NET, not Get-FileHash: that one fails when PowerShell 7 starts 5.1.
    $stream = [IO.File]::OpenRead("$tmp\app.tar.gz")
    try { $got = -join ([Security.Cryptography.SHA256]::Create().ComputeHash($stream) | ForEach-Object { $_.ToString("x2") }) } finally { $stream.Close() }
    if ($got -ne $t.sha256) { Fail "the download is damaged (checksum mismatch); try again" }
    & $tar -xzf "$tmp\app.tar.gz" -C $tmp
    if ($LASTEXITCODE -or -not (Test-Path "$tmp\herdr-app\herdr-app.exe")) { Fail "the download holds no complete app" }

    # A running app's folder can be renamed, not deleted: the old one goes
    # now if it can, else on the next install.
    New-Item -ItemType Directory -Force (Split-Path $dir) | Out-Null
    Remove-Item -Recurse -Force "$dir.old" -ErrorAction SilentlyContinue
    if (Test-Path $dir) { Rename-Item $dir "$dir.old" }
    Move-Item "$tmp\herdr-app" $dir
    Remove-Item -Recurse -Force "$dir.old" -ErrorAction SilentlyContinue

    $exe = Join-Path $dir "herdr-app.exe"
    $menu = Join-Path ([Environment]::GetFolderPath("Programs")) "Herdr.lnk"
    New-HerdrShortcut $menu $exe
    # A pinned shortcut keeps resolving to the exe path until it carries
    # Herdr's AppUserModelID, and a second pin made while a stale Herdr.lnk
    # was there is named "Herdr (2).lnk". Repair the pinned copy (Explorer
    # reads it on the next pin or restart).
    Repair-HerdrPinnedShortcut

    # Older archives from release mirrors may not include an uninstaller.
    $uninstaller = Join-Path $dir "uninstall.ps1"
    if (Test-Path -LiteralPath $uninstaller) {
        $powershell = Join-Path $env:SystemRoot "System32\WindowsPowerShell\v1.0\powershell.exe"
        & $powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $uninstaller -RegisterVersion $m.version
        if ($LASTEXITCODE) {
            Write-Warning "Herdr was installed, but its Installed Apps entry could not be registered (exit $LASTEXITCODE)."
        }
    }

    # The raw user PATH, so %VARIABLES% in it stay unexpanded and keep their type.
    $key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey("Environment", $true)
    $raw = [string]$key.GetValue("Path", "", [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
    $listed = $raw -split ";" | Where-Object { $_.Trim().TrimEnd("\") -ieq $dir.TrimEnd("\") }
    if (-not $listed) {
        $kind = if ($key.GetValueNames() -contains "Path") { $key.GetValueKind("Path") } else { [Microsoft.Win32.RegistryValueKind]::ExpandString }
        $key.SetValue("Path", $(if ($raw) { "$($raw.TrimEnd(';'));$dir" } else { $dir }), $kind)
        # Setting any user variable tells running programs the environment changed.
        [Environment]::SetEnvironmentVariable("HERDR_INSTALLING", "1", "User")
        [Environment]::SetEnvironmentVariable("HERDR_INSTALLING", $null, "User")
    }
    $key.Close()
    if (($env:Path -split ";") -notcontains $dir) { $env:Path += ";$dir" }

    # The core: installed only if there's none yet. One that's already there
    # is left alone; the app updates it.
    $core = Join-Path $env:LOCALAPPDATA "Programs\herdr-core\herdr-core.exe"
    if (-not (Test-Path $core) -and -not (Get-Command herdr-core -ErrorAction SilentlyContinue)) {
        try {
            $env:HERDR_RELEASES_URL = $releases
            Invoke-RestMethod "$releases/core/install.ps1" | Invoke-Expression
        } catch {
            Write-Host "herdr-core didn't install; Herdr will offer it when it opens."
        }
    }

    Write-Host "Herdr is installed. Open it from the Start menu, or run: herdr-app"
} finally {
    Remove-Item -Recurse -Force $tmp -ErrorAction SilentlyContinue
}
}
