# Builds this checkout and installs it for the current Windows user.

# Herdr tells Windows it is "dev.herdr.app" (src/main.rs, set_app_identity) so
# toasts and the taskbar group under that ID. A shortcut without it resolves
# to the exe path instead, and a pinned Herdr plus a running one turn into two
# taskbar buttons.
function Set-HerdrShortcutAppId($Path) {
    if (-not ("HerdrShortcut" -as [type])) {
        Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;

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
}
'@
    }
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
# A shortcut pinned before Herdr named itself to Windows keeps resolving to
# the exe path; update the pinned copy too (Explorer reads it on the next pin
# or restart).
$pinned = Join-Path ([Environment]::GetFolderPath("ApplicationData")) "Microsoft\Internet Explorer\Quick Launch\User Pinned\TaskBar\Herdr.lnk"
if (Test-Path -LiteralPath $pinned) { Set-HerdrShortcutAppId $pinned }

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
