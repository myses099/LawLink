function Test-MappedRepositoryContent {
    param(
        [Parameter(Mandatory = $true)][string]$MappedRoot,
        [Parameter(Mandatory = $true)][string]$RepoRoot
    )

    $relativeFiles = @(
        "android\gradlew.bat",
        "android\variables.gradle"
    )
    foreach ($relativeFile in $relativeFiles) {
        try {
            $mappedBytes = [IO.File]::ReadAllBytes(
                (Join-Path $MappedRoot $relativeFile)
            )
            $repoBytes = [IO.File]::ReadAllBytes(
                (Join-Path $RepoRoot $relativeFile)
            )
            if ($mappedBytes.Length -ne $repoBytes.Length) {
                return $false
            }
            $sha256 = [Security.Cryptography.SHA256]::Create()
            try {
                $mappedHash = $sha256.ComputeHash($mappedBytes)
                $repoHash = $sha256.ComputeHash($repoBytes)
            } finally {
                $sha256.Dispose()
            }
            if (
                [Convert]::ToBase64String($mappedHash) -cne
                [Convert]::ToBase64String($repoHash)
            ) {
                return $false
            }
        } catch {
            return $false
        }
    }
    return $true
}

function Invoke-SubstCommand {
    param(
        [Parameter(Mandatory = $true)][string]$DriveLetter,
        [Parameter(Mandatory = $true)][string]$Argument
    )

    & subst.exe "${DriveLetter}:" $Argument
    return $LASTEXITCODE
}

function Get-VerifiedReleaseBuildPath {
    param(
        [Parameter(Mandatory = $true)][string]$RepoRoot,
        [string[]]$CandidateDrives = @(
            "Z",
            "Y",
            "X",
            "W",
            "V",
            "U",
            "T"
        ),
        [scriptblock]$SubstCommand = {
            param($DriveLetter, $Argument)
            Invoke-SubstCommand `
                -DriveLetter $DriveLetter `
                -Argument $Argument
        },
        [scriptblock]$ProbeMappedRoot = {
            param($MappedRoot, $RepositoryRoot)
            Test-MappedRepositoryContent `
                -MappedRoot $MappedRoot `
                -RepoRoot $RepositoryRoot
        }
    )

    foreach ($driveLetter in $CandidateDrives) {
        $mapExitCode = & $SubstCommand $driveLetter $RepoRoot
        if ($mapExitCode -ne 0) {
            continue
        }
        $mappedRoot = "${driveLetter}:\"
        try {
            $verified = & $ProbeMappedRoot $mappedRoot $RepoRoot
        } catch {
            $verified = $false
        }
        if ($verified) {
            return [pscustomobject]@{
                Root = $mappedRoot
                Drive = $driveLetter
            }
        }
        [void](& $SubstCommand $driveLetter "/D")
    }
    throw "No verified ASCII drive mapping is available."
}

function Remove-VerifiedReleaseDrive {
    param(
        [Parameter(Mandatory = $true)][string]$DriveLetter,
        [scriptblock]$SubstCommand = {
            param($Letter, $Argument)
            Invoke-SubstCommand `
                -DriveLetter $Letter `
                -Argument $Argument
        }
    )

    return (& $SubstCommand $DriveLetter "/D")
}
