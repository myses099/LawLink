[CmdletBinding()]
param()

$ErrorActionPreference = "Stop"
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

$temporaryRoots = New-Object Collections.Generic.List[string]
try {
    $repoFixture = Join-Path (
        [IO.Path]::GetTempPath()
    ) ("lawlink-drive-repo-" + [Guid]::NewGuid().ToString("N"))
    $mappedFixture = Join-Path (
        [IO.Path]::GetTempPath()
    ) ("lawlink-drive-mapped-" + [Guid]::NewGuid().ToString("N"))
    foreach ($root in @($repoFixture, $mappedFixture)) {
        $temporaryRoots.Add($root)
        [void][IO.Directory]::CreateDirectory(
            (Join-Path $root "android")
        )
    }
    foreach ($file in @("gradlew.bat", "variables.gradle")) {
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
        (Join-Path $mappedFixture "android\variables.gradle"),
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
    Write-Output "PASS: mapped repository content verification."

    $attempts = New-Object Collections.Generic.List[string]
    $cleanups = New-Object Collections.Generic.List[string]
    $substMock = {
        param($DriveLetter, $Argument)
        $attempts.Add("${DriveLetter}:$Argument")
        if ($Argument -eq "/D") {
            $cleanups.Add($DriveLetter)
            return 0
        }
        if ($DriveLetter -eq "Z") {
            return 2
        }
        if ($DriveLetter -eq "Y") {
            return 0
        }
        if ($DriveLetter -eq "X") {
            return 0
        }
        return 1
    }
    $probeMock = {
        param($MappedRoot, $RepositoryRoot)
        if ($MappedRoot -eq "Y:\") {
            throw "Mapped files are unreadable."
        }
        return $MappedRoot -eq "X:\"
    }
    $mapping = Get-VerifiedReleaseBuildPath `
        -RepoRoot $repoFixture `
        -CandidateDrives @("Z", "Y", "X") `
        -SubstCommand $substMock `
        -ProbeMappedRoot $probeMock
    Assert-True `
        -Condition ($mapping.Drive -eq "X") `
        -Message "Verified mapping did not continue to X."
    Assert-True `
        -Condition (-not $cleanups.Contains("Z")) `
        -Message "Unmapped disconnected Z drive was cleaned unnecessarily."
    Assert-True `
        -Condition $cleanups.Contains("Y") `
        -Message "Wrong/unreadable Y mapping was not removed immediately."
    Assert-True `
        -Condition (-not $cleanups.Contains("X")) `
        -Message "Verified X mapping was removed."
    Write-Output "PASS: disconnected/unreadable/occupied drive failover."
} finally {
    foreach ($root in $temporaryRoots) {
        if (Test-Path -LiteralPath $root) {
            [IO.Directory]::Delete($root, $true)
        }
    }
}
