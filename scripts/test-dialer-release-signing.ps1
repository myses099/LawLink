[CmdletBinding()]
param()

$ErrorActionPreference = "Stop"
$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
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

$mappedDrive = $null
try {
    $mappedDrive = @("Z", "Y", "X", "W", "V", "U", "T") |
        Where-Object { -not (Test-Path "${_}:\") } |
        Select-Object -First 1
    if (-not $mappedDrive) {
        throw "No free drive letter is available for the ASCII build path."
    }
    & subst.exe "${mappedDrive}:" $repoRoot
    if ($LASTEXITCODE -ne 0) {
        throw "Failed to map an ASCII build path."
    }

    $env:JAVA_HOME =
        "C:\Program Files\Microsoft\jdk-21.0.13.103-hotspot"
    $env:ANDROID_HOME = "D:\AndroidSdkLawLink"
    $env:ANDROID_SDK_ROOT = $env:ANDROID_HOME
    $gradlew = "${mappedDrive}:\android\gradlew.bat"
    $androidProject = "${mappedDrive}:\android"
    $cases = @(
        @{
            Name = "forced Gradle property"
            Arguments = @("help", "-PrequireReleaseSigning=true")
        },
        @{
            Name = "signingReport"
            Arguments = @("signingReport")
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

    foreach ($case in $cases) {
        $command = (
            'call "{0}" -p "{1}" --no-daemon {2}' -f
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
                "reason: " + $case.Name
            )
        }
        Write-Output "PASS: $($case.Name) rejected missing signing env."
    }
} finally {
    if ($mappedDrive -and (Test-Path "${mappedDrive}:\")) {
        & subst.exe "${mappedDrive}:" /D | Out-Null
    }
    foreach ($name in $signingEnvironmentNames) {
        [Environment]::SetEnvironmentVariable(
            $name,
            $savedEnvironment[$name],
            "Process"
        )
    }
}
