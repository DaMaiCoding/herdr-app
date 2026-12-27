$ErrorActionPreference = "Stop"
. "$PSScriptRoot\install-windows.ps1"

function Assert($Condition, $Message) {
    if (-not $Condition) { throw $Message }
}

$tmp = Join-Path ([IO.Path]::GetTempPath()) "herdr-install-test-$([guid]::NewGuid().ToString('N'))"
New-Item -ItemType Directory -Path $tmp | Out-Null
try {
    $binary = Join-Path $tmp "build.exe"
    $icon = Join-Path $tmp "icon.svg"
    $destination = Join-Path $tmp "Programs\herdr-app"
    Set-Content -LiteralPath $binary -Value "first build"
    Set-Content -LiteralPath $icon -Value "icon"
    Install-HerdrAppFiles $binary $icon $destination
    Assert ((Get-Content "$destination\herdr-app.exe") -eq "first build") "First install lost the binary"
    Assert ((Get-Content "$destination\herdr-app.svg") -eq "icon") "First install lost the icon"
    Assert (Test-Path "$destination\uninstall.ps1") "First install lost the uninstaller"

    # The shortcut must carry the app's AppUserModelID, or Windows shows a
    # pinned Herdr and a running one as two taskbar buttons.
    $shortcut = Join-Path $tmp "Herdr.lnk"
    New-HerdrShortcut $shortcut "$destination\herdr-app.exe"
    Assert ([HerdrShortcut]::GetAppId($shortcut) -eq "dev.herdr.app") "Shortcut has no AppUserModelID"
    $link = (New-Object -ComObject WScript.Shell).CreateShortcut($shortcut)
    Assert ($link.TargetPath -eq "$destination\herdr-app.exe") "Shortcut target is wrong"

    Set-Content -LiteralPath $binary -Value "new build"
    Install-HerdrAppFiles $binary $icon $destination
    Assert ((Get-Content "$destination\herdr-app.exe") -eq "new build") "Replacement kept the old binary"
    Assert ((Get-ChildItem (Split-Path $destination)).Count -eq 1) "Replacement left temporary files"

    # Fail the promotion, then the rollback too, using real moves otherwise.
    function Rename-Item {
        param($LiteralPath, $NewName)
        $script:moves++
        if ($script:failMoves -contains $script:moves) { throw "injected move failure $script:moves" }
        Microsoft.PowerShell.Management\Rename-Item -LiteralPath $LiteralPath -NewName $NewName
    }
    foreach ($failures in @(@(2), @(2, 3))) {
        $script:moves = 0
        $script:failMoves = $failures
        $errorText = $null
        try { Install-HerdrAppFiles $binary $icon $destination }
        catch { $errorText = $_.ToString() }
        Assert ($null -ne $errorText) "Failed installation reported success"
        if ($failures.Count -eq 1) {
            Assert ((Get-Content "$destination\herdr-app.exe") -eq "new build") "Rollback lost the previous build"
        } else {
            $backup = Get-ChildItem (Split-Path $destination) -Directory -Filter "herdr-app.old-*"
            Assert ($backup.Count -eq 1) "Failed rollback lost the backup"
            Assert ($errorText.Contains($backup.FullName)) "Failed rollback did not report the backup path"
            Assert ((Get-Content "$($backup.FullName)\herdr-app.exe") -eq "new build") "Failed rollback damaged the backup"
        }
        Assert (-not (Get-ChildItem (Split-Path $destination) -Directory -Filter "herdr-app.install-*")) "Failed install left staging files"
    }
    # A second pin made while a stale Herdr.lnk sat in the pinned folder is
    # named "Herdr (2).lnk"; the taskbar shows that name. Repair renames the
    # pinned record and file back to Herdr.lnk and drops stray copies.
    function New-PinnedRecord([string]$Name) {
        $utf16 = [Text.Encoding]::Unicode.GetBytes("$Name`0")
        $blk = New-Object System.Collections.Generic.List[byte]
        $blk.AddRange([byte[]](0, 0, 9, 0, 4, 0, 0xef, 0xbe))
        $blk.AddRange([byte[]](0x9b, 0x5d, 0x66, 0x57, 0x9b, 0x5d, 0x66, 0x57))
        $blk.AddRange([byte[]](0x2e, 0, 0, 0))
        $blk.AddRange([byte[]]::new(8))
        $blk.AddRange([byte[]]::new(14))
        $blk.AddRange([byte[]](1, 0x27, 0x33, 0))
        $blk.AddRange($utf16)
        $trailer = 4 + $utf16.Length
        $blk.AddRange([byte[]](($trailer -band 0xFF), (($trailer -shr 8) -band 0xFF)))
        $bsize = $blk.Count
        $blk[0] = [byte]($bsize -band 0xFF); $blk[1] = [byte](($bsize -shr 8) -band 0xFF)
        $item = New-Object System.Collections.Generic.List[byte]
        $item.AddRange([byte[]](0, 0, 0x32, 0, 0x77, 5, 0, 0, 0x97, 0x5d, 0xe5, 0x71, 0x20, 0))
        $item.AddRange([Text.Encoding]::ASCII.GetBytes("$Name`0"))
        if (($item.Count % 2) -ne 0) { $item.Add(0) }
        $item.AddRange($blk)
        $isize = $item.Count
        $item[0] = [byte]($isize -band 0xFF); $item[1] = [byte](($isize -shr 8) -band 0xFF)
        $data = New-Object System.Collections.Generic.List[byte]
        $data.AddRange([byte[]](20, 0, 0x1f))      # root item (not a file entry)
        $data.AddRange([byte[]]::new(17))
        $data.AddRange([byte[]](24, 0, 0x31))      # folder item
        $data.AddRange([byte[]]::new(21))
        $data.AddRange($item)
        $data.AddRange([byte[]](0, 0))             # IDList terminator
        $rec = New-Object System.Collections.Generic.List[byte]
        $rec.Add(0)
        $rec.AddRange([BitConverter]::GetBytes([int]$data.Count))
        $rec.AddRange($data)
        return ,$rec.ToArray()
    }

    $stale = New-PinnedRecord "Herdr.lnk"
    $dup = New-PinnedRecord "Herdr (2).lnk"
    $other = New-PinnedRecord "Other.lnk"
    $blob = [byte[]]($other + $stale + $dup)
    Assert (([HerdrShortcut]::PinnedShortcutNames($blob) -join ",") -eq "Other.lnk,Herdr.lnk,Herdr (2).lnk") "Fixture names wrong"
    $fixedFrom = $null
    $repaired = [HerdrShortcut]::RepairPinnedShortcut($blob, "Herdr.lnk", [ref]$fixedFrom)
    Assert ($fixedFrom -eq "Herdr (2).lnk") "Repair did not report the duplicate pin"
    Assert (([HerdrShortcut]::PinnedShortcutNames($repaired) -join ",") -eq "Other.lnk,Herdr.lnk") "Repair kept a second Herdr pin"
    Assert ($repaired.Length -lt $blob.Length) "Repair did not shrink the duplicate record"
    Assert (-not ([Text.Encoding]::ASCII.GetString($repaired).Contains("(2)"))) "Repair left the numbered name in the record"
    $again = $null
    Assert ($null -eq [HerdrShortcut]::RepairPinnedShortcut($repaired, "Herdr.lnk", [ref]$again)) "Repair is not idempotent"
    Assert ($null -eq [HerdrShortcut]::RepairPinnedShortcut([byte[]](1, 2, 3), "Herdr.lnk", [ref]$again)) "Repair touched a malformed blob"

    $pinDir = Join-Path $tmp "Pinned"
    New-Item -ItemType Directory -Path $pinDir | Out-Null
    $exePath = "$destination\herdr-app.exe"
    New-HerdrShortcut (Join-Path $pinDir "Herdr.lnk") $exePath
    New-HerdrShortcut (Join-Path $pinDir "Herdr (2).lnk") $exePath
    New-HerdrShortcut (Join-Path $pinDir "Herdr (3).lnk") $exePath
    $regPath = "HKCU:\Software\HerdrInstallTest-$PID"
    New-Item -Path $regPath -Force | Out-Null
    New-ItemProperty -Path $regPath -Name Favorites -PropertyType Binary -Value $blob | Out-Null
    New-ItemProperty -Path $regPath -Name FavoritesChanges -PropertyType DWord -Value 5 | Out-Null
    try {
        Repair-HerdrPinnedShortcut $pinDir $regPath
        Assert (Test-Path (Join-Path $pinDir "Herdr.lnk")) "Repair lost the pinned shortcut"
        Assert (-not (Test-Path (Join-Path $pinDir "Herdr (2).lnk"))) "Repair left the numbered copy"
        Assert (-not (Test-Path (Join-Path $pinDir "Herdr (3).lnk"))) "Repair left a stray copy"
        $after = [byte[]](Get-ItemProperty -Path $regPath -Name Favorites).Favorites
        Assert (([HerdrShortcut]::PinnedShortcutNames($after) -join ",") -eq "Other.lnk,Herdr.lnk") "Repair did not update the pinned list"
        Assert ((Get-ItemProperty -Path $regPath -Name FavoritesChanges).FavoritesChanges -eq 6) "Repair did not mark the pinned list changed"
        Assert ([HerdrShortcut]::GetAppId((Join-Path $pinDir "Herdr.lnk")) -eq "dev.herdr.app") "Repaired shortcut lost its AppUserModelID"
    } finally {
        Remove-Item -Path $regPath -Recurse -Force -ErrorAction SilentlyContinue
    }

    Write-Host "Installer file replacement and rollback checks passed."
} finally {
    Remove-Item Function:Rename-Item -ErrorAction SilentlyContinue
    Remove-Item -LiteralPath $tmp -Recurse -Force
}
