# Builds this checkout and installs it for the current Windows user.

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

function Install-HerdrAppFiles($Binary, $Icon, $Destination) {
    $ErrorActionPreference = "Stop"
    $Destination = [IO.Path]::GetFullPath($Destination)
    $stage = "$Destination.install-$([guid]::NewGuid().ToString('N'))"
    $backup = "$Destination.old-$([guid]::NewGuid().ToString('N'))"
    $installed = $false
    try {
        New-Item -ItemType Directory -Path $stage -Force | Out-Null
        Copy-Item -LiteralPath $Binary -Destination "$stage\herdr-app.exe"
        Copy-Item -LiteralPath $Icon -Destination "$stage\herdr-app.svg"
        Copy-Item -LiteralPath "$PSScriptRoot\..\distribution\uninstall.ps1" -Destination $stage
        # Renaming the folder leaves an already running app alive.
        if (Test-Path -LiteralPath $Destination) {
            Rename-Item -LiteralPath $Destination -NewName (Split-Path $backup -Leaf)
        }
        try {
            Rename-Item -LiteralPath $stage -NewName (Split-Path $Destination -Leaf)
        } catch {
            $installError = $_
            if (Test-Path -LiteralPath $backup) {
                try {
                    Rename-Item -LiteralPath $backup -NewName (Split-Path $Destination -Leaf)
                } catch {
                    throw "Installation failed: $installError. Could not restore the previous build at ${backup}: $_"
                }
            }
            throw $installError
        }
        $installed = $true
    } finally {
        if (Test-Path -LiteralPath $stage) {
            Remove-Item -LiteralPath $stage -Recurse -Force
        }
        if ($installed -and (Test-Path -LiteralPath $backup)) {
            try { Remove-Item -LiteralPath $backup -Recurse -Force }
            catch { Write-Warning "Previous build remains at $backup. Remove it after quitting Herdr." }
        }
    }
}

# Dot-sourcing exposes only the file operation for isolated installer tests.
if ($MyInvocation.InvocationName -eq '.') { return }
$ErrorActionPreference = "Stop"
. "$PSScriptRoot\..\distribution\uninstall.ps1"
if ($env:OS -ne "Windows_NT") { throw "This installer requires Windows." }

Push-Location "$PSScriptRoot\.."
try {
    cargo build --release --locked --target-dir target
    if ($LASTEXITCODE) { throw "Herdr build failed (exit $LASTEXITCODE)." }
    $dir = Join-Path $env:LOCALAPPDATA "Programs\herdr-app"
    Install-HerdrAppFiles "target\release\herdr-app.exe" "assets\icons\herdr-ui-icon-clean.svg" $dir
    $version = cargo pkgid --locked -p herdr-app
    if ($LASTEXITCODE) { throw "Could not read Herdr's package version (exit $LASTEXITCODE)." }
} finally {
    Pop-Location
}

$menu = Join-Path ([Environment]::GetFolderPath("Programs")) "Herdr.lnk"
New-HerdrShortcut $menu (Join-Path $dir "herdr-app.exe")
# A pinned shortcut keeps resolving to the exe path until it carries Herdr's
# AppUserModelID, and a second pin made while a stale Herdr.lnk was there is
# named "Herdr (2).lnk". Repair the pinned copy (Explorer reads it on the
# next pin or restart).
Repair-HerdrPinnedShortcut

# Keep literal %VARIABLES% and the existing registry value type in PATH.
$key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey("Environment", $true)
try {
    $raw = [string]$key.GetValue("Path", "", [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
    $listed = $raw -split ";" | Where-Object { $_.Trim().TrimEnd("\") -ieq $dir.TrimEnd("\") }
    if (-not $listed) {
        $kind = if ($key.GetValueNames() -contains "Path") { $key.GetValueKind("Path") } else { [Microsoft.Win32.RegistryValueKind]::ExpandString }
        $key.SetValue("Path", $(if ($raw) { "$($raw.TrimEnd(';'));$dir" } else { $dir }), $kind)
        [Environment]::SetEnvironmentVariable("HERDR_INSTALLING", "1", "User")
        [Environment]::SetEnvironmentVariable("HERDR_INSTALLING", $null, "User")
    }
} finally {
    $key.Close()
}
if (($env:Path -split ";") -notcontains $dir) { $env:Path += ";$dir" }
Register-HerdrUninstall $dir ($version -replace '^.*#(?:.*@)?', '')
Write-Host "Installed herdr-app. Quit and reopen Herdr to use the new build."
