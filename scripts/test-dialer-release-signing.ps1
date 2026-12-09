[CmdletBinding()]
param(
    [ValidateRange(1, 10)]
    [int]$Repeats = 3
)

$ErrorActionPreference = "Stop"
$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
. (Join-Path $PSScriptRoot "dialer-release-drive.ps1")
$signingEnvironmentNames = @(
    "KEYSTORE_PATH",
    "STORE_PASSWORD",
    "KEY_PASSWORD",
    "KEY_ALIAS"
)
$savedEnvironment = @{}
foreach ($name in $signingEnvironmentNames) {
    $savedEnvironment[$name] = [Environment]::GetEnvironmentVariable(
        $name,
        "Process"
    )
    [Environment]::SetEnvironmentVariable($name, $null, "Process")
}
$savedTemp = $env:TEMP
$savedTmp = $env:TMP
$gradleTempRoot = Get-AsciiGradleTempRoot `
    -PreferredVolumeRoot "D:\"
$env:TEMP = $gradleTempRoot
$env:TMP = $gradleTempRoot

$mapping = $null
try {
    $mapping = New-AsciiRepoJunction -RepoRoot $repoRoot

    $env:JAVA_HOME =
        "C:\Program Files\Microsoft\jdk-21.0.13.103-hotspot"
    $env:ANDROID_HOME = "D:\AndroidSdkLawLink"
    $env:ANDROID_SDK_ROOT = $env:ANDROID_HOME
    $gradlew = Join-Path $mapping.Root "android\gradlew.bat"
    $androidProject = Join-Path $mapping.Root "android"
    $cases = @(
        @{
            Name = "forced Gradle property"
            Arguments = @("help", "-PrequireReleaseSigning=true")
        },
        @{
            Name = "aR task abbreviation"
            Arguments = @("aR")
        },
        @{
            Name = "signingReport"
            Arguments = @("signingReport")
        },
        @{
            Name = "packageRelease"
            Arguments = @("packageRelease")
        },
        @{
            Name = "bundle"
            Arguments = @("bundle")
        },
        @{
            Name = "assemble"
            Arguments = @("assemble")
        },
        @{
            Name = "build"
            Arguments = @("build")
        }
    )

    $passed = 0
    for ($round = 1; $round -le $Repeats; $round++) {
        Write-Output "ROUND: $round/$Repeats"
        foreach ($case in $cases) {
            $command = (
                'call "{0}" -p "{1}" --no-daemon --console=plain {2}' -f
                    $gradlew,
                    $androidProject,
                    ($case.Arguments -join " ")
            )
            $previousErrorActionPreference = $ErrorActionPreference
            $ErrorActionPreference = "Continue"
            $output = & $env:ComSpec /d /s /c $command 2>&1 |
                Out-String
            $exitCode = $LASTEXITCODE
            $ErrorActionPreference = $previousErrorActionPreference
            if ($exitCode -eq 0) {
                throw (
                    "Release signing fail-closed test unexpectedly passed: " +
                    $case.Name
                )
            }
            if (
                -not $output.Contains(
                    "Release signing environment is incomplete"
                )
            ) {
                throw (
                    "Release signing fail-closed test failed for an unexpected " +
                    "reason: " + $case.Name + "`r`n" + $output
                )
            }
            $passed += 1
        }
    }
    Write-Output (
        "FAIL-CLOSED SUMMARY: {0}/{1} passed across {2} rounds." -f
            $passed,
            ($cases.Count * $Repeats),
            $Repeats
    )

    $junctionRoot = Join-Path $env:USERPROFILE (
        ".lawlink-release-junction-" + [Guid]::NewGuid().ToString("N")
    )
    try {
        New-Item `
            -ItemType Junction `
            -Path $junctionRoot `
            -Target $repoRoot |
            Out-Null
        $linkedSecretPath = Join-Path $junctionRoot (
            "android\release-cert-sha256.txt"
        )
        $wrapper = Join-Path $repoRoot (
            "scripts\build-dialer-release.ps1"
        )
        $previousErrorActionPreference = $ErrorActionPreference
        $ErrorActionPreference = "Continue"
        $junctionOutput = & powershell.exe `
            -NoProfile `
            -ExecutionPolicy Bypass `
            -File $wrapper `
            -Action VerifyBackup `
            -EncryptedBackupPath $linkedSecretPath 2>&1 |
            Out-String
        $junctionExitCode = $LASTEXITCODE
        $ErrorActionPreference = $previousErrorActionPreference
        if ($junctionExitCode -eq 0) {
            throw "Secret path junction test unexpectedly passed."
        }
        if (
            -not $junctionOutput.Contains(
                "symbolic links or junctions"
            )
        ) {
            throw "Secret path junction test failed for an unexpected reason."
        }
        Write-Output "PASS: secret path junction was rejected."
    } finally {
        if (Test-Path -LiteralPath $junctionRoot) {
            $junctionItem = Get-Item -LiteralPath $junctionRoot -Force
            if ($junctionItem.LinkType -ne "Junction") {
                throw "Refusing to remove an unexpected reparse point."
            }
            [IO.Directory]::Delete($junctionRoot, $false)
        }
    }
} finally {
    if ($mapping) {
        Remove-AsciiRepoJunction -Mapping $mapping -RepoRoot $repoRoot
    }
    foreach ($name in $signingEnvironmentNames) {
        [Environment]::SetEnvironmentVariable(
            $name,
            $savedEnvironment[$name],
            "Process"
        )
    }
    $env:TEMP = $savedTemp
    $env:TMP = $savedTmp
}
