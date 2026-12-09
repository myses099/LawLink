function Get-FileSha256Hex {
    param([Parameter(Mandatory = $true)][string]$Path)

    $stream = [IO.File]::OpenRead($Path)
    $sha256 = [Security.Cryptography.SHA256]::Create()
    try {
        return (
            [BitConverter]::ToString(
                $sha256.ComputeHash($stream)
            )
        ).Replace("-", "").ToLowerInvariant()
    } finally {
        $sha256.Dispose()
        $stream.Dispose()
    }
}

function Test-MappedRepositoryContent {
    param(
        [Parameter(Mandatory = $true)][string]$MappedRoot,
        [Parameter(Mandatory = $true)][string]$RepoRoot
    )

    $relativeFiles = @(
        "android\settings.gradle",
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

function Get-LocalFixedVolumeRoot {
    param([string]$PreferredRoot = "D:\")

    $candidates = @(
        [IO.DriveInfo]::GetDrives() |
            Where-Object {
                $_.DriveType -eq [IO.DriveType]::Fixed -and
                $_.IsReady
            } |
            ForEach-Object { $_.RootDirectory.FullName }
    )
    $preferred = $candidates |
        Where-Object {
            $_.TrimEnd("\") -ieq $PreferredRoot.TrimEnd("\")
        } |
        Select-Object -First 1
    if ($preferred) {
        return $preferred
    }
    $fallback = $candidates | Select-Object -First 1
    if ($fallback) {
        return $fallback
    }
    throw "No local fixed volume is available for the ASCII junction."
}

function Get-AsciiGradleTempRoot {
    param([string]$PreferredVolumeRoot = "D:\")

    $volumeRoot = Get-LocalFixedVolumeRoot `
        -PreferredRoot $PreferredVolumeRoot
    $tempRoot = Join-Path $volumeRoot "Temp"
    if (-not (Test-Path -LiteralPath $tempRoot)) {
        New-Item -ItemType Directory -Path $tempRoot | Out-Null
    }
    $tempRoot = [IO.Path]::GetFullPath($tempRoot)
    if ($tempRoot -notmatch "^[\x00-\x7F]+$") {
        throw "The Gradle temp root must be ASCII."
    }
    $tempItem = Get-Item -LiteralPath $tempRoot -Force
    if (
        ($tempItem.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0
    ) {
        throw "The Gradle temp root must not be a reparse point."
    }
    return $tempRoot
}

function Invoke-GradleHelpProbe {
    param(
        [Parameter(Mandatory = $true)][string]$GradleWrapper,
        [Parameter(Mandatory = $true)][string]$AndroidProject
    )

    $candidateJavaHome =
        "C:\Program Files\Microsoft\jdk-21.0.13.103-hotspot"
    $javaHome = $env:JAVA_HOME
    $javaHomeIs21 = $false
    if ($javaHome) {
        $releaseFile = Join-Path $javaHome "release"
        if (Test-Path -LiteralPath $releaseFile -PathType Leaf) {
            $releaseInfo = [IO.File]::ReadAllText($releaseFile)
            $javaHomeIs21 = $releaseInfo -match 'JAVA_VERSION="21\.'
        }
    }
    if (
        -not $javaHomeIs21 -and
        (Test-Path -LiteralPath (
            Join-Path $candidateJavaHome "bin\java.exe"
        ))
    ) {
        $javaHome = $candidateJavaHome
    }
    $androidSdkRoot = if ($env:ANDROID_SDK_ROOT) {
        $env:ANDROID_SDK_ROOT
    } elseif ($env:ANDROID_HOME) {
        $env:ANDROID_HOME
    } elseif (Test-Path -LiteralPath "D:\AndroidSdkLawLink") {
        "D:\AndroidSdkLawLink"
    } else {
        ""
    }
    $gradleTempRoot = Get-AsciiGradleTempRoot `
        -PreferredVolumeRoot "D:\"
    $launcher = Join-Path ([IO.Path]::GetTempPath()) (
        "lawlink-junction-help-" + [Guid]::NewGuid().ToString("N") + ".cmd"
    )
    $process = $null
    try {
        [IO.File]::WriteAllText(
            $launcher,
            (
                '@echo off' + "`r`n" +
                'call "{0}" -p "{1}" help --no-daemon --console=plain' -f
                    $GradleWrapper,
                    $AndroidProject
            ),
            [Text.Encoding]::ASCII
        )
        $startInfo = New-Object Diagnostics.ProcessStartInfo
        $startInfo.FileName = $env:ComSpec
        $startInfo.Arguments = '/d /s /c ""{0}""' -f $launcher
        $startInfo.WorkingDirectory = $AndroidProject
        $startInfo.UseShellExecute = $false
        $startInfo.CreateNoWindow = $true
        $startInfo.RedirectStandardOutput = $true
        $startInfo.RedirectStandardError = $true
        $startInfo.EnvironmentVariables["TEMP"] = $gradleTempRoot
        $startInfo.EnvironmentVariables["TMP"] = $gradleTempRoot
        $startInfo.EnvironmentVariables["TMPDIR"] = $gradleTempRoot
        if ($javaHome) {
            $startInfo.EnvironmentVariables["JAVA_HOME"] = $javaHome
        }
        if ($androidSdkRoot) {
            $startInfo.EnvironmentVariables["ANDROID_HOME"] =
                $androidSdkRoot
            $startInfo.EnvironmentVariables["ANDROID_SDK_ROOT"] =
                $androidSdkRoot
        }
        foreach ($name in @(
            "KEYSTORE_PATH",
            "STORE_PASSWORD",
            "KEY_PASSWORD",
            "KEY_ALIAS",
            "LAWLINK_ANDROID_BUILD_ROOT"
        )) {
            [void]$startInfo.EnvironmentVariables.Remove($name)
        }
        $process = New-Object Diagnostics.Process
        $process.StartInfo = $startInfo
        if (-not $process.Start()) {
            throw "Unable to run Gradle help through the junction."
        }
        $stdout = $process.StandardOutput.ReadToEnd()
        $stderr = $process.StandardError.ReadToEnd()
        $process.WaitForExit()
        $combined = $stdout + $stderr
        if ($process.ExitCode -ne 0) {
            $diagnostic = $combined.Trim()
            if ($diagnostic.Length -gt 6000) {
                $diagnostic = $diagnostic.Substring(0, 6000)
            }
            throw (
                "Gradle help failed through the ASCII junction with exit " +
                "code $($process.ExitCode).`r`n$diagnostic"
            )
        }
        if (
            -not (
                $combined.Contains("Welcome to Gradle") -or
                $combined.Contains("To see a list of available tasks")
            )
        ) {
            throw "Gradle help did not return the expected output."
        }
    } finally {
        if ($process) {
            $process.Dispose()
        }
        if (Test-Path -LiteralPath $launcher) {
            [IO.File]::Delete($launcher)
        }
    }
}

function Remove-JunctionLinkOnly {
    param([Parameter(Mandatory = $true)][string]$JunctionPath)

    $junctionItem = Get-Item -LiteralPath $JunctionPath -Force
    if ($junctionItem.LinkType -ne "Junction") {
        throw "Refusing to remove a non-junction build path."
    }
    try {
        $junctionItem | Remove-Item -Force -ErrorAction Stop
    } catch {
        # Windows PowerShell 5.1 can throw NullReferenceException for
        # junction reparse points even though the junction is valid.
        [IO.Directory]::Delete($JunctionPath, $false)
    }
    if (Test-Path -LiteralPath $JunctionPath) {
        throw "Junction cleanup did not remove the link."
    }
}

function New-AsciiRepoJunction {
    param(
        [Parameter(Mandatory = $true)][string]$RepoRoot,
        [string]$PreferredVolumeRoot = "D:\",
        [string]$JunctionPath = ""
    )

    $resolvedRepo = (Resolve-Path -LiteralPath $RepoRoot).ProviderPath
    if ($JunctionPath) {
        $junction = [IO.Path]::GetFullPath($JunctionPath)
        if (Test-Path -LiteralPath $junction) {
            throw "Requested junction path already exists."
        }
    } else {
        $volumeRoot = Get-LocalFixedVolumeRoot `
            -PreferredRoot $PreferredVolumeRoot
        do {
            $junction = Join-Path $volumeRoot (
                "LawLinkRepoBuild-" + [Guid]::NewGuid().ToString("N")
            )
        } while (Test-Path -LiteralPath $junction)
    }
    if ($junction -notmatch "^[\x00-\x7F]+$") {
        throw "The junction path must be ASCII."
    }

    $probePath = $null
    try {
        New-Item `
            -ItemType Junction `
            -Path $junction `
            -Target $resolvedRepo |
            Out-Null
        $junctionItem = Get-Item -LiteralPath $junction -Force
        if ($junctionItem.LinkType -ne "Junction") {
            throw "ASCII build path is not a junction."
        }
        $target = [IO.Path]::GetFullPath([string]$junctionItem.Target)
        if (
            -not $target.TrimEnd("\").Equals(
                $resolvedRepo.TrimEnd("\"),
                [StringComparison]::OrdinalIgnoreCase
            )
        ) {
            throw "ASCII junction target does not match the repository."
        }
        if (
            -not (
                Test-MappedRepositoryContent `
                    -MappedRoot $junction `
                    -RepoRoot $resolvedRepo
            )
        ) {
            throw "Mapped repository files do not match the source repository."
        }

        $mappedBuildRoot = Join-Path $junction "android\build"
        if (-not (Test-Path -LiteralPath $mappedBuildRoot)) {
            New-Item -ItemType Directory -Path $mappedBuildRoot |
                Out-Null
        }
        $probePath = Join-Path $mappedBuildRoot (
            "lawlink-junction-probe-" + [Guid]::NewGuid().ToString("N")
        )
        $probeValue = [Guid]::NewGuid().ToString("N")
        [IO.File]::WriteAllText($probePath, $probeValue)
        if ([IO.File]::ReadAllText($probePath) -ne $probeValue) {
            throw "Junction write/read probe failed."
        }
        [IO.File]::Delete($probePath)
        $probePath = $null

        Invoke-GradleHelpProbe `
            -GradleWrapper (Join-Path $junction "android\gradlew.bat") `
            -AndroidProject (Join-Path $junction "android")
        return [pscustomobject]@{
            Root = $junction
            JunctionPath = $junction
            RepoRoot = $resolvedRepo
        }
    } catch {
        if ($probePath -and (Test-Path -LiteralPath $probePath)) {
            [IO.File]::Delete($probePath)
        }
        if (Test-Path -LiteralPath $junction) {
            Remove-JunctionLinkOnly -JunctionPath $junction
        }
        throw
    }
}

function Remove-AsciiRepoJunction {
    param(
        [Parameter(Mandatory = $true)]$Mapping,
        [Parameter(Mandatory = $true)][string]$RepoRoot
    )

    $junction = [IO.Path]::GetFullPath($Mapping.JunctionPath)
    if (-not (Test-Path -LiteralPath $junction)) {
        return
    }
    $junctionItem = Get-Item -LiteralPath $junction -Force
    $target = [IO.Path]::GetFullPath([string]$junctionItem.Target)
    $expectedRepo = [IO.Path]::GetFullPath($RepoRoot)
    if (
        -not $target.TrimEnd("\").Equals(
            $expectedRepo.TrimEnd("\"),
            [StringComparison]::OrdinalIgnoreCase
        )
    ) {
        throw "Refusing to remove a junction with an unexpected target."
    }
    Remove-JunctionLinkOnly -JunctionPath $junction
    if (
        -not (
            Test-Path -LiteralPath (
                Join-Path $expectedRepo "android\variables.gradle"
            )
        )
    ) {
        throw "Source repository was affected by junction cleanup."
    }
}
