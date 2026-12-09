[CmdletBinding()]
param()

$ErrorActionPreference = "Stop"
$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
. (Join-Path $PSScriptRoot "dialer-release-drive.ps1")

function Assert-True {
    param(
        [Parameter(Mandatory = $true)][bool]$Condition,
        [Parameter(Mandatory = $true)][string]$Message
    )
    if (-not $Condition) {
        throw $Message
    }
}

$mapping = $null
$occupiedPath = $null
$failedJunctionPath = $null
$sourceSentinel = $null
$temporaryRoots = New-Object Collections.Generic.List[string]
try {
    foreach ($relativeFile in @(
        "scripts\build-dialer-release.ps1",
        "scripts\test-dialer-release-signing.ps1",
        "scripts\dialer-release-drive.ps1"
    )) {
        $contents = [IO.File]::ReadAllText(
            (Join-Path $repoRoot $relativeFile)
        )
        $forbiddenCommand = "sub" + "st"
        Assert-True `
            -Condition (-not $contents.Contains($forbiddenCommand)) `
            -Message "A runtime script still references the removed drive strategy."
    }
    Write-Output "PASS: no removable-drive mapping strategy in runtime scripts."

    $repoFixture = Join-Path (
        [IO.Path]::GetTempPath()
    ) ("lawlink-junction-repo-" + [Guid]::NewGuid().ToString("N"))
    $mappedFixture = Join-Path (
        [IO.Path]::GetTempPath()
    ) ("lawlink-junction-mapped-" + [Guid]::NewGuid().ToString("N"))
    foreach ($root in @($repoFixture, $mappedFixture)) {
        $temporaryRoots.Add($root)
        [void][IO.Directory]::CreateDirectory(
            (Join-Path $root "android")
        )
    }
    foreach ($file in @(
        "settings.gradle",
        "gradlew.bat",
        "variables.gradle"
    )) {
        $contents = "fixture:$file"
        [IO.File]::WriteAllText(
            (Join-Path $repoFixture "android\$file"),
            $contents
        )
        [IO.File]::WriteAllText(
            (Join-Path $mappedFixture "android\$file"),
            $contents
        )
    }
    Assert-True `
        -Condition (
            Test-MappedRepositoryContent `
                -MappedRoot $mappedFixture `
                -RepoRoot $repoFixture
        ) `
        -Message "Matching repository fixture was rejected."
    [IO.File]::WriteAllText(
        (Join-Path $mappedFixture "android\settings.gradle"),
        "wrong-repository"
    )
    Assert-True `
        -Condition (
            -not (
                Test-MappedRepositoryContent `
                    -MappedRoot $mappedFixture `
                    -RepoRoot $repoFixture
            )
        ) `
        -Message "Mismatched repository fixture was accepted."
    Write-Output "PASS: junction target content verification."

    $gradleTempRoot = Get-AsciiGradleTempRoot `
        -PreferredVolumeRoot "D:\"
    Assert-True `
        -Condition ($gradleTempRoot -match "^[\x00-\x7F]+$") `
        -Message "Gradle temp root is not ASCII."
    Assert-True `
        -Condition (Test-Path -LiteralPath $gradleTempRoot -PathType Container) `
        -Message "Gradle temp root was not created."
    Assert-True `
        -Condition (
            (
                (Get-Item -LiteralPath $gradleTempRoot -Force).Attributes -band
                [IO.FileAttributes]::ReparsePoint
            ) -eq 0
        ) `
        -Message "Gradle temp root is a reparse point."
    $tempProbePath = Join-Path $gradleTempRoot (
        "lawlink-gradle-temp-probe-" + [Guid]::NewGuid().ToString("N")
    )
    [IO.File]::WriteAllText($tempProbePath, "temp-probe")
    Assert-True `
        -Condition (
            [IO.File]::ReadAllText($tempProbePath) -eq "temp-probe"
        ) `
        -Message "Gradle temp root write/read probe failed."
    [IO.File]::Delete($tempProbePath)
    Write-Output "PASS: ASCII Gradle temp root."

    $sourceBuildRoot = Join-Path $repoRoot "android\build"
    if (-not (Test-Path -LiteralPath $sourceBuildRoot)) {
        New-Item -ItemType Directory -Path $sourceBuildRoot |
            Out-Null
    }
    $sourceSentinel = Join-Path $sourceBuildRoot (
        "lawlink-junction-source-sentinel-" + [Guid]::NewGuid().ToString("N")
    )
    [IO.File]::WriteAllText($sourceSentinel, "source-must-remain")
    $sourceHashes = @{}
    foreach ($file in @(
        "android\settings.gradle",
        "android\gradlew.bat",
        "android\variables.gradle"
    )) {
        $sourceHashes[$file] = Get-FileSha256Hex `
            -Path (Join-Path $repoRoot $file)
    }

    $mapping = New-AsciiRepoJunction `
        -RepoRoot $repoRoot `
        -PreferredVolumeRoot "D:\"
    $mappingPath = $mapping.JunctionPath
    Assert-True `
        -Condition (
            $mappingPath -match (
                "^[A-Z]:\\LawLinkRepoBuild-[0-9a-f]{32}$"
            )
        ) `
        -Message "Unexpected ASCII junction path."
    Assert-True `
        -Condition (
            (Get-Item -LiteralPath $mappingPath -Force).LinkType -eq
            "Junction"
        ) `
        -Message "Build path is not a junction."
    Assert-True `
        -Condition (Test-Path -LiteralPath $sourceSentinel) `
        -Message "Source sentinel disappeared while junction was active."
    Remove-AsciiRepoJunction -Mapping $mapping -RepoRoot $repoRoot
    $mapping = $null
    Assert-True `
        -Condition (-not (Test-Path -LiteralPath $mappingPath)) `
        -Message "Junction cleanup did not remove only the link."
    Assert-True `
        -Condition (Test-Path -LiteralPath $sourceSentinel) `
        -Message "Source repository content disappeared after cleanup."
    foreach ($file in $sourceHashes.Keys) {
        Assert-True `
            -Condition (
                (Get-FileSha256Hex `
                    -Path (Join-Path $repoRoot $file)) -eq
                $sourceHashes[$file]
            ) `
            -Message "Source repository file changed after junction cleanup."
    }
    Write-Output "PASS: junction lifecycle and link-only cleanup."

    $localRoot = Get-LocalFixedVolumeRoot -PreferredRoot "D:\"
    $failedRepoFixture = Join-Path (
        [IO.Path]::GetTempPath()
    ) ("lawlink-junction-failure-" + [Guid]::NewGuid().ToString("N"))
    $temporaryRoots.Add($failedRepoFixture)
    [void][IO.Directory]::CreateDirectory(
        (Join-Path $failedRepoFixture "android")
    )
    foreach ($file in @("settings.gradle", "variables.gradle")) {
        [IO.File]::WriteAllText(
            (Join-Path $failedRepoFixture "android\$file"),
            "fixture:$file"
        )
    }
    [IO.File]::WriteAllText(
        (Join-Path $failedRepoFixture "android\gradlew.bat"),
        (
            "@echo off" + "`r`n" +
            "echo synthetic-help-failure 1>&2" + "`r`n" +
            "exit /b 9" + "`r`n"
        ),
        [Text.Encoding]::ASCII
    )
    do {
        $failedJunctionPath = Join-Path $localRoot (
            "LawLinkRepoBuild-" + [Guid]::NewGuid().ToString("N")
        )
    } while (Test-Path -LiteralPath $failedJunctionPath)
    $helpFailure = $null
    try {
        [void](New-AsciiRepoJunction `
            -RepoRoot $failedRepoFixture `
            -JunctionPath $failedJunctionPath)
    } catch {
        $helpFailure = $_.Exception.Message
    }
    Assert-True `
        -Condition ($helpFailure -and $helpFailure.Contains("exit code 9")) `
        -Message "Junction help failure was not surfaced with its exit code."
    Assert-True `
        -Condition ($helpFailure.Contains("synthetic-help-failure")) `
        -Message "Junction help failure diagnostics were swallowed."
    Assert-True `
        -Condition (-not (Test-Path -LiteralPath $failedJunctionPath)) `
        -Message "Failed help probe left its junction behind."
    foreach ($file in @(
        "settings.gradle",
        "variables.gradle",
        "gradlew.bat"
    )) {
        Assert-True `
            -Condition (
                Test-Path -LiteralPath (
                    Join-Path $failedRepoFixture "android\$file"
                )
            ) `
            -Message "Failed help probe removed source repository content."
    }
    $failedJunctionPath = $null
    Write-Output "PASS: failed Gradle help removes only the junction."

    do {
        $occupiedPath = Join-Path $localRoot (
            "LawLinkRepoBuild-" + [Guid]::NewGuid().ToString("N")
        )
    } while (Test-Path -LiteralPath $occupiedPath)
    [void][IO.Directory]::CreateDirectory($occupiedPath)
    $occupiedSentinel = Join-Path $occupiedPath "occupied-sentinel.txt"
    [IO.File]::WriteAllText($occupiedSentinel, "must-remain")
    $occupiedRejected = $false
    try {
        [void](New-AsciiRepoJunction `
            -RepoRoot $repoRoot `
            -JunctionPath $occupiedPath)
    } catch {
        $occupiedRejected = $_.Exception.Message.Contains(
            "already exists"
        )
    }
    Assert-True `
        -Condition $occupiedRejected `
        -Message "Preexisting junction path was not rejected."
    Assert-True `
        -Condition (Test-Path -LiteralPath $occupiedSentinel) `
        -Message "Preexisting occupied path was modified."
    $occupiedItem = Get-Item -LiteralPath $occupiedPath -Force
    Assert-True `
        -Condition (
            ($occupiedItem.Attributes -band [IO.FileAttributes]::ReparsePoint) -eq 0
        ) `
        -Message "Preexisting occupied path became a junction."
    Write-Output "PASS: occupied junction path handling."
} catch {
    throw
} finally {
    if ($mapping) {
        Remove-AsciiRepoJunction -Mapping $mapping -RepoRoot $repoRoot
    }
    if ($failedJunctionPath -and (Test-Path -LiteralPath $failedJunctionPath)) {
        $failedItem = Get-Item -LiteralPath $failedJunctionPath -Force
        if ($failedItem.LinkType -eq "Junction") {
            Remove-JunctionLinkOnly -JunctionPath $failedJunctionPath
        }
    }
    if ($occupiedPath -and (Test-Path -LiteralPath $occupiedPath)) {
        $sentinel = Join-Path $occupiedPath "occupied-sentinel.txt"
        if (Test-Path -LiteralPath $sentinel) {
            [IO.File]::Delete($sentinel)
        }
        [IO.Directory]::Delete($occupiedPath, $false)
    }
    if ($sourceSentinel -and (Test-Path -LiteralPath $sourceSentinel)) {
        [IO.File]::Delete($sourceSentinel)
    }
    foreach ($root in $temporaryRoots) {
        if (Test-Path -LiteralPath $root) {
            [IO.Directory]::Delete($root, $true)
        }
    }
}
