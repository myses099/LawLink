[CmdletBinding()]
param(
    [ValidateSet("Build", "CreateBackup", "VerifyBackup")]
    [string]$Action = "Build",

    [string[]]$GradleTasks = @(
        "clean",
        "testDebugUnitTest",
        "assembleRelease"
    ),

    [string]$CredentialPath = (
        Join-Path $env:USERPROFILE (
            ".lawlink\secrets\" +
            "lawlink-dialer-release.credentials.dpapi"
        )
    ),

    [string]$EncryptedBackupPath = (
        Join-Path $env:USERPROFILE (
            ".lawlink\secrets\" +
            "lawlink-dialer-release-keystore.aes256"
        )
    ),

    [string]$RecoveryPassphraseDpapiPath = (
        Join-Path $env:USERPROFILE (
            ".lawlink\secrets\" +
            "lawlink-dialer-release-recovery-passphrase.dpapi"
        )
    ),

    [string]$RecoveryCredentialTarget = (
        "LawLink/dialer-release-recovery-passphrase"
    ),

    [string]$JavaHome = $env:JAVA_HOME,

    [string]$AndroidSdkRoot = $env:ANDROID_SDK_ROOT
)

$ErrorActionPreference = "Stop"
Add-Type -AssemblyName System.Security
$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$releaseCertPath = Join-Path $repoRoot (
    "android\release-cert-sha256.txt"
)
$signingEnvironmentNames = @(
    "KEYSTORE_PATH",
    "STORE_PASSWORD",
    "KEY_PASSWORD",
    "KEY_ALIAS"
)
$backupMagic = [Text.Encoding]::ASCII.GetBytes("LLKSAES1")
$backupIterations = 200000
$backupSaltLength = 16
$backupIvLength = 16
$backupHmacLength = 32

$candidateJavaHome =
    "C:\Program Files\Microsoft\jdk-21.0.13.103-hotspot"
$javaHomeIs21 = $false
if ($JavaHome -and (Test-Path (Join-Path $JavaHome "bin\java.exe"))) {
    $releaseFile = Join-Path $JavaHome "release"
    if (Test-Path -LiteralPath $releaseFile -PathType Leaf) {
        $releaseInfo = Get-Content -LiteralPath $releaseFile -Raw
        $javaHomeIs21 = $releaseInfo -match 'JAVA_VERSION="21\.'
    }
}
if (
    -not $javaHomeIs21 -and
    (Test-Path (Join-Path $candidateJavaHome "bin\java.exe"))
) {
    $JavaHome = $candidateJavaHome
}
if (-not $AndroidSdkRoot) {
    if ($env:ANDROID_HOME) {
        $AndroidSdkRoot = $env:ANDROID_HOME
    } elseif (Test-Path "D:\AndroidSdkLawLink") {
        $AndroidSdkRoot = "D:\AndroidSdkLawLink"
    }
}

if (-not $JavaHome -or -not (Test-Path (Join-Path $JavaHome "bin\java.exe"))) {
    throw "A JDK 21 JAVA_HOME is required."
}
if (-not $AndroidSdkRoot -or -not (Test-Path $AndroidSdkRoot)) {
    throw "ANDROID_SDK_ROOT is required."
}

if (-not ("LawLinkReleaseNative" -as [type])) {
    Add-Type -TypeDefinition @"
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text;

public static class LawLinkReleaseNative
{
    private const uint CRED_TYPE_GENERIC = 1;
    private const uint CRED_PERSIST_LOCAL_MACHINE = 2;
    private const uint MOVEFILE_REPLACE_EXISTING = 0x1;
    private const uint MOVEFILE_WRITE_THROUGH = 0x8;

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct CREDENTIAL
    {
        public uint Flags;
        public uint Type;
        public IntPtr TargetName;
        public IntPtr Comment;
        public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;
        public uint CredentialBlobSize;
        public IntPtr CredentialBlob;
        public uint Persist;
        public uint AttributeCount;
        public IntPtr Attributes;
        public IntPtr TargetAlias;
        public IntPtr UserName;
    }

    [DllImport(
        "advapi32.dll",
        EntryPoint = "CredWriteW",
        CharSet = CharSet.Unicode,
        SetLastError = true
    )]
    private static extern bool CredWrite(
        [In] ref CREDENTIAL credential,
        uint flags
    );

    [DllImport(
        "advapi32.dll",
        EntryPoint = "CredReadW",
        CharSet = CharSet.Unicode,
        SetLastError = true
    )]
    private static extern bool CredRead(
        string target,
        uint type,
        uint flags,
        out IntPtr credential
    );

    [DllImport("advapi32.dll")]
    private static extern void CredFree(IntPtr buffer);

    [DllImport(
        "kernel32.dll",
        EntryPoint = "MoveFileExW",
        CharSet = CharSet.Unicode,
        SetLastError = true
    )]
    private static extern bool MoveFileEx(
        string existingFileName,
        string newFileName,
        uint flags
    );

    public static void WriteGenericCredential(
        string target,
        string userName,
        string secret
    )
    {
        IntPtr targetPtr = IntPtr.Zero;
        IntPtr userPtr = IntPtr.Zero;
        IntPtr commentPtr = IntPtr.Zero;
        IntPtr blobPtr = IntPtr.Zero;
        byte[] blob = Encoding.Unicode.GetBytes(secret);
        try
        {
            targetPtr = Marshal.StringToCoTaskMemUni(target);
            userPtr = Marshal.StringToCoTaskMemUni(userName);
            commentPtr = Marshal.StringToCoTaskMemUni(
                "LawLink dialer release recovery passphrase"
            );
            blobPtr = Marshal.AllocHGlobal(blob.Length);
            Marshal.Copy(blob, 0, blobPtr, blob.Length);
            CREDENTIAL credential = new CREDENTIAL
            {
                Type = CRED_TYPE_GENERIC,
                TargetName = targetPtr,
                Comment = commentPtr,
                CredentialBlobSize = (uint)blob.Length,
                CredentialBlob = blobPtr,
                Persist = CRED_PERSIST_LOCAL_MACHINE,
                UserName = userPtr,
            };
            if (!CredWrite(ref credential, 0))
            {
                throw new Win32Exception(
                    Marshal.GetLastWin32Error(),
                    "CredWrite failed"
                );
            }
        }
        finally
        {
            if (blobPtr != IntPtr.Zero)
            {
                for (int index = 0; index < blob.Length; index++)
                {
                    Marshal.WriteByte(blobPtr, index, 0);
                }
                Marshal.FreeHGlobal(blobPtr);
                Array.Clear(blob, 0, blob.Length);
            }
            if (targetPtr != IntPtr.Zero)
            {
                Marshal.ZeroFreeCoTaskMemUnicode(targetPtr);
            }
            if (userPtr != IntPtr.Zero)
            {
                Marshal.ZeroFreeCoTaskMemUnicode(userPtr);
            }
            if (commentPtr != IntPtr.Zero)
            {
                Marshal.ZeroFreeCoTaskMemUnicode(commentPtr);
            }
        }
    }

    public static string ReadGenericCredential(string target)
    {
        IntPtr credentialPtr;
        if (!CredRead(target, CRED_TYPE_GENERIC, 0, out credentialPtr))
        {
            throw new Win32Exception(
                Marshal.GetLastWin32Error(),
                "CredRead failed"
            );
        }
        byte[] blob = null;
        try
        {
            CREDENTIAL credential = (CREDENTIAL)Marshal.PtrToStructure(
                credentialPtr,
                typeof(CREDENTIAL)
            );
            blob = new byte[credential.CredentialBlobSize];
            Marshal.Copy(
                credential.CredentialBlob,
                blob,
                0,
                blob.Length
            );
            return Encoding.Unicode.GetString(blob);
        }
        finally
        {
            if (blob != null)
            {
                Array.Clear(blob, 0, blob.Length);
            }
            CredFree(credentialPtr);
        }
    }

    public static void AtomicReplaceFile(
        string temporaryPath,
        string destinationPath
    )
    {
        if (!MoveFileEx(
            temporaryPath,
            destinationPath,
            MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH
        ))
        {
            throw new Win32Exception(
                Marshal.GetLastWin32Error(),
                "MoveFileEx failed"
            );
        }
    }
}
"@
}

function Assert-OutsideRepository {
    param([Parameter(Mandatory = $true)][string]$Path)

    $absolutePath = [IO.Path]::GetFullPath($Path)
    $repositoryPrefix = $repoRoot.TrimEnd(
        [IO.Path]::DirectorySeparatorChar,
        [IO.Path]::AltDirectorySeparatorChar
    ) + [IO.Path]::DirectorySeparatorChar
    if (
        $absolutePath.StartsWith(
            $repositoryPrefix,
            [StringComparison]::OrdinalIgnoreCase
        )
    ) {
        throw "Signing material must remain outside the Git repository."
    }
}

function Read-DpapiJson {
    param([Parameter(Mandatory = $true)][string]$Path)

    Assert-OutsideRepository -Path $Path
    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) {
        throw "Required DPAPI credential file is missing."
    }
    $cipher = [IO.File]::ReadAllBytes($Path)
    $plain = [Security.Cryptography.ProtectedData]::Unprotect(
        $cipher,
        $null,
        [Security.Cryptography.DataProtectionScope]::CurrentUser
    )
    try {
        $json = [Text.Encoding]::UTF8.GetString($plain)
        return $json | ConvertFrom-Json
    } catch {
        throw "The DPAPI credential file is invalid."
    } finally {
        [Array]::Clear($plain, 0, $plain.Length)
    }
}

function Get-ReleaseCredentials {
    $credentials = Read-DpapiJson -Path $CredentialPath
    foreach (
        $property in @(
            "keystorePath",
            "storePassword",
            "keyPassword",
            "keyAlias"
        )
    ) {
        if (
            -not ($credentials.PSObject.Properties.Name -contains $property) -or
            [string]::IsNullOrWhiteSpace([string]$credentials.$property)
        ) {
            throw "The DPAPI signing record is incomplete."
        }
    }
    $keystorePath = [IO.Path]::GetFullPath(
        [string]$credentials.keystorePath
    )
    Assert-OutsideRepository -Path $keystorePath
    if (-not (Test-Path -LiteralPath $keystorePath -PathType Leaf)) {
        throw "The release keystore is missing."
    }
    return [pscustomobject]@{
        keystorePath = $keystorePath
        storePassword = [string]$credentials.storePassword
        keyPassword = [string]$credentials.keyPassword
        keyAlias = [string]$credentials.keyAlias
    }
}

function Get-Sha256Hex {
    param([Parameter(Mandatory = $true)][byte[]]$Bytes)

    $sha256 = [Security.Cryptography.SHA256]::Create()
    try {
        return (
            [BitConverter]::ToString($sha256.ComputeHash($Bytes))
        ).Replace("-", "").ToLowerInvariant()
    } finally {
        $sha256.Dispose()
    }
}

function Write-AtomicBytes {
    param(
        [Parameter(Mandatory = $true)][string]$Path,
        [Parameter(Mandatory = $true)][byte[]]$Bytes
    )

    $directory = Split-Path -Parent $Path
    if (-not (Test-Path -LiteralPath $directory)) {
        New-Item -ItemType Directory -Path $directory -Force |
            Out-Null
    }
    $temporaryPath = Join-Path $directory (
        ".{0}.{1}.tmp" -f (
            Split-Path -Leaf $Path
        ), [Guid]::NewGuid().ToString("N")
    )
    $stream = $null
    try {
        $stream = New-Object IO.FileStream -ArgumentList @(
            $temporaryPath,
            [IO.FileMode]::CreateNew,
            [IO.FileAccess]::Write,
            [IO.FileShare]::None,
            4096,
            [IO.FileOptions]::WriteThrough
        )
        $stream.Write($Bytes, 0, $Bytes.Length)
        $stream.Flush($true)
        $stream.Dispose()
        $stream = $null
        [LawLinkReleaseNative]::AtomicReplaceFile(
            $temporaryPath,
            $Path
        )
    } finally {
        if ($stream) {
            $stream.Dispose()
        }
        if (Test-Path -LiteralPath $temporaryPath) {
            Remove-Item -LiteralPath $temporaryPath -Force
        }
    }
}

function New-RandomBytes {
    param([Parameter(Mandatory = $true)][int]$Length)

    $bytes = New-Object byte[] $Length
    $generator = [Security.Cryptography.RandomNumberGenerator]::Create()
    try {
        $generator.GetBytes($bytes)
        return $bytes
    } finally {
        $generator.Dispose()
    }
}

function New-RecoveryPassphrase {
    $bytes = New-RandomBytes -Length 64
    return [Convert]::ToBase64String($bytes).
        Replace("+", "A").
        Replace("/", "B").
        TrimEnd("=")
}

function Get-BackupKeys {
    param(
        [Parameter(Mandatory = $true)][string]$Passphrase,
        [Parameter(Mandatory = $true)][byte[]]$Salt
    )

    $derive = New-Object Security.Cryptography.Rfc2898DeriveBytes(
        $Passphrase,
        $Salt,
        $backupIterations,
        [Security.Cryptography.HashAlgorithmName]::SHA256
    )
    try {
        $material = $derive.GetBytes(64)
        $encryptionKey = New-Object byte[] 32
        $hmacKey = New-Object byte[] 32
        [Array]::Copy($material, 0, $encryptionKey, 0, 32)
        [Array]::Copy($material, 32, $hmacKey, 0, 32)
        [Array]::Clear($material, 0, $material.Length)
        return [pscustomobject]@{
            encryptionKey = $encryptionKey
            hmacKey = $hmacKey
        }
    } finally {
        $derive.Dispose()
    }
}

function Protect-KeystoreBackup {
    param(
        [Parameter(Mandatory = $true)][byte[]]$Plaintext,
        [Parameter(Mandatory = $true)][string]$Passphrase
    )

    $salt = New-RandomBytes -Length $backupSaltLength
    $iv = New-RandomBytes -Length $backupIvLength
    $keys = Get-BackupKeys -Passphrase $Passphrase -Salt $salt
    $aes = [Security.Cryptography.Aes]::Create()
    try {
        $aes.KeySize = 256
        $aes.Mode = [Security.Cryptography.CipherMode]::CBC
        $aes.Padding = [Security.Cryptography.PaddingMode]::PKCS7
        $aes.Key = $keys.encryptionKey
        $aes.IV = $iv
        $encryptor = $aes.CreateEncryptor()
        try {
            $ciphertext = $encryptor.TransformFinalBlock(
                $Plaintext,
                0,
                $Plaintext.Length
            )
        } finally {
            $encryptor.Dispose()
        }
    } finally {
        $aes.Dispose()
    }

    $headerAndCipher = New-Object byte[] (
        $backupMagic.Length +
        $salt.Length +
        $iv.Length +
        $ciphertext.Length
    )
    $offset = 0
    foreach ($segment in @($backupMagic, $salt, $iv, $ciphertext)) {
        [Array]::Copy(
            $segment,
            0,
            $headerAndCipher,
            $offset,
            $segment.Length
        )
        $offset += $segment.Length
    }
    $hmac = [Security.Cryptography.HMACSHA256]::new($keys.hmacKey)
    try {
        $tag = $hmac.ComputeHash($headerAndCipher)
    } finally {
        $hmac.Dispose()
    }
    $envelope = New-Object byte[] (
        $headerAndCipher.Length + $tag.Length
    )
    [Array]::Copy(
        $headerAndCipher,
        0,
        $envelope,
        0,
        $headerAndCipher.Length
    )
    [Array]::Copy(
        $tag,
        0,
        $envelope,
        $headerAndCipher.Length,
        $tag.Length
    )
    [Array]::Clear($keys.encryptionKey, 0, $keys.encryptionKey.Length)
    [Array]::Clear($keys.hmacKey, 0, $keys.hmacKey.Length)
    [Array]::Clear($headerAndCipher, 0, $headerAndCipher.Length)
    return $envelope
}

function Test-FixedTimeEqual {
    param(
        [Parameter(Mandatory = $true)][byte[]]$Left,
        [Parameter(Mandatory = $true)][byte[]]$Right
    )

    if ($Left.Length -ne $Right.Length) {
        return $false
    }
    $difference = 0
    for ($index = 0; $index -lt $Left.Length; $index++) {
        $difference = $difference -bor (
            $Left[$index] -bxor $Right[$index]
        )
    }
    return $difference -eq 0
}

function Unprotect-KeystoreBackup {
    param(
        [Parameter(Mandatory = $true)][byte[]]$Envelope,
        [Parameter(Mandatory = $true)][string]$Passphrase
    )

    $minimumLength =
        $backupMagic.Length +
        $backupSaltLength +
        $backupIvLength +
        16 +
        $backupHmacLength
    if ($Envelope.Length -lt $minimumLength) {
        throw "The encrypted keystore backup is truncated."
    }
    $payloadLength = $Envelope.Length - $backupHmacLength
    $payload = New-Object byte[] $payloadLength
    $tag = New-Object byte[] $backupHmacLength
    [Array]::Copy($Envelope, 0, $payload, 0, $payloadLength)
    [Array]::Copy(
        $Envelope,
        $payloadLength,
        $tag,
        0,
        $backupHmacLength
    )
    for ($index = 0; $index -lt $backupMagic.Length; $index++) {
        if ($payload[$index] -ne $backupMagic[$index]) {
            throw "The encrypted keystore backup has an invalid format."
        }
    }
    $offset = $backupMagic.Length
    $salt = New-Object byte[] $backupSaltLength
    [Array]::Copy($payload, $offset, $salt, 0, $salt.Length)
    $offset += $salt.Length
    $iv = New-Object byte[] $backupIvLength
    [Array]::Copy($payload, $offset, $iv, 0, $iv.Length)
    $offset += $iv.Length
    $ciphertextLength = $payload.Length - $offset
    $ciphertext = New-Object byte[] $ciphertextLength
    [Array]::Copy(
        $payload,
        $offset,
        $ciphertext,
        0,
        $ciphertextLength
    )

    $keys = Get-BackupKeys -Passphrase $Passphrase -Salt $salt
    $hmac = [Security.Cryptography.HMACSHA256]::new($keys.hmacKey)
    try {
        $expectedTag = $hmac.ComputeHash($payload)
    } finally {
        $hmac.Dispose()
    }
    if (-not (Test-FixedTimeEqual -Left $expectedTag -Right $tag)) {
        throw "The encrypted keystore backup failed integrity verification."
    }
    $aes = [Security.Cryptography.Aes]::Create()
    try {
        $aes.KeySize = 256
        $aes.Mode = [Security.Cryptography.CipherMode]::CBC
        $aes.Padding = [Security.Cryptography.PaddingMode]::PKCS7
        $aes.Key = $keys.encryptionKey
        $aes.IV = $iv
        $decryptor = $aes.CreateDecryptor()
        try {
            return $decryptor.TransformFinalBlock(
                $ciphertext,
                0,
                $ciphertext.Length
            )
        } finally {
            $decryptor.Dispose()
        }
    } finally {
        $aes.Dispose()
        [Array]::Clear(
            $keys.encryptionKey,
            0,
            $keys.encryptionKey.Length
        )
        [Array]::Clear($keys.hmacKey, 0, $keys.hmacKey.Length)
        [Array]::Clear($payload, 0, $payload.Length)
        [Array]::Clear($expectedTag, 0, $expectedTag.Length)
    }
}

function Read-RecoveryPassphrase {
    $record = Read-DpapiJson -Path $RecoveryPassphraseDpapiPath
    if ([string]::IsNullOrWhiteSpace([string]$record.passphrase)) {
        throw "The DPAPI recovery passphrase record is incomplete."
    }
    $dpapiPassphrase = [string]$record.passphrase
    $credentialPassphrase =
        [LawLinkReleaseNative]::ReadGenericCredential(
            $RecoveryCredentialTarget
        )
    if ($dpapiPassphrase -cne $credentialPassphrase) {
        throw "Recovery passphrase copies do not match."
    }
    return $dpapiPassphrase
}

function Get-ExpectedReleaseCertificateSha256 {
    if (-not (Test-Path -LiteralPath $releaseCertPath -PathType Leaf)) {
        throw "android/release-cert-sha256.txt is missing."
    }
    $expected = (
        Get-Content -LiteralPath $releaseCertPath -Raw
    ).Trim().ToLowerInvariant()
    if ($expected -notmatch "^[0-9a-f]{64}$") {
        throw "android/release-cert-sha256.txt must contain 64 hex."
    }
    return $expected
}

function Get-KeytoolCertificateSha256 {
    param(
        [Parameter(Mandatory = $true)][string]$KeystorePath,
        [Parameter(Mandatory = $true)][string]$Alias,
        [Parameter(Mandatory = $true)][string]$StorePassword
    )

    $keytool = Join-Path $JavaHome "bin\keytool.exe"
    if (-not (Test-Path -LiteralPath $keytool -PathType Leaf)) {
        throw "keytool is missing from JAVA_HOME."
    }
    $startInfo = New-Object Diagnostics.ProcessStartInfo
    $startInfo.FileName = $keytool
    $startInfo.Arguments = (
        '-list -v -keystore "{0}" ' +
        '-storepass:env LAWLINK_VERIFY_STORE_PASS -alias "{1}"'
    ) -f $KeystorePath, $Alias
    $startInfo.UseShellExecute = $false
    $startInfo.CreateNoWindow = $true
    $startInfo.RedirectStandardOutput = $true
    $startInfo.RedirectStandardError = $true
    $startInfo.EnvironmentVariables[
        "LAWLINK_VERIFY_STORE_PASS"
    ] = $StorePassword
    $process = New-Object Diagnostics.Process
    $process.StartInfo = $startInfo
    try {
        if (-not $process.Start()) {
            throw "Failed to start keytool."
        }
        $stdout = $process.StandardOutput.ReadToEnd()
        $stderr = $process.StandardError.ReadToEnd()
        $process.WaitForExit()
        if ($process.ExitCode -ne 0) {
            throw "keytool failed to inspect the release certificate."
        }
        $match = [regex]::Match(
            ($stdout + $stderr),
            "SHA256:\s*([0-9A-F:]+)"
        )
        if (-not $match.Success) {
            throw "keytool did not return a certificate SHA256."
        }
        return $match.Groups[1].Value.
            Replace(":", "").
            ToLowerInvariant()
    } finally {
        $process.Dispose()
    }
}

function Get-ReleaseBuildPath {
    if ($repoRoot -match "^[\x00-\x7F]+$") {
        return [pscustomobject]@{
            Root = $repoRoot
            Drive = $null
        }
    }
    foreach ($letter in @("Z", "Y", "X", "W", "V", "U", "T")) {
        if (-not (Test-Path "${letter}:\")) {
            & subst.exe "${letter}:" $repoRoot
            if ($LASTEXITCODE -ne 0) {
                throw "Failed to map an ASCII release build path."
            }
            return [pscustomobject]@{
                Root = "${letter}:\"
                Drive = $letter
            }
        }
    }
    throw "No free drive letter is available for the release build."
}

function Invoke-GradleReleaseBuild {
    param([Parameter(Mandatory = $true)]$Credentials)

    foreach ($task in $GradleTasks) {
        if ($task -notmatch "^[A-Za-z0-9:_-]+$") {
            throw "Invalid Gradle task name."
        }
    }
    $mapping = Get-ReleaseBuildPath
    $launcherPath = $null
    try {
        $gradlew = Join-Path $mapping.Root "android\gradlew.bat"
        $androidProject = Join-Path $mapping.Root "android"
        if (-not (Test-Path -LiteralPath $gradlew -PathType Leaf)) {
            throw "Gradle wrapper is missing."
        }
        $launcherDirectory = Join-Path (
            [IO.Path]::GetTempPath()
        ) ("lawlink-dialer-gradle-" + [Guid]::NewGuid().ToString("N"))
        New-Item -ItemType Directory -Path $launcherDirectory |
            Out-Null
        $launcherPath = Join-Path $launcherDirectory "run.cmd"
        $launcherText = (
            '@echo off' + "`r`n" +
            'call "{0}" -p "{1}" --no-daemon {2}' -f
                $gradlew,
                $androidProject,
                ($GradleTasks -join " ")
        )
        [IO.File]::WriteAllText(
            $launcherPath,
            $launcherText,
            [Text.Encoding]::ASCII
        )

        $startInfo = New-Object Diagnostics.ProcessStartInfo
        $startInfo.FileName = $env:ComSpec
        $startInfo.Arguments = '/d /s /c ""{0}""' -f $launcherPath
        $startInfo.WorkingDirectory = $repoRoot
        $startInfo.UseShellExecute = $false
        $startInfo.EnvironmentVariables["JAVA_HOME"] = $JavaHome
        $startInfo.EnvironmentVariables["ANDROID_HOME"] =
            $AndroidSdkRoot
        $startInfo.EnvironmentVariables["ANDROID_SDK_ROOT"] =
            $AndroidSdkRoot
        $startInfo.EnvironmentVariables["KEYSTORE_PATH"] =
            $Credentials.keystorePath
        $startInfo.EnvironmentVariables["STORE_PASSWORD"] =
            $Credentials.storePassword
        $startInfo.EnvironmentVariables["KEY_PASSWORD"] =
            $Credentials.keyPassword
        $startInfo.EnvironmentVariables["KEY_ALIAS"] =
            $Credentials.keyAlias
        $process = New-Object Diagnostics.Process
        $process.StartInfo = $startInfo
        try {
            if (-not $process.Start()) {
                throw "Failed to start the Gradle release build."
            }
            $process.WaitForExit()
            if ($process.ExitCode -ne 0) {
                throw (
                    "Gradle release build failed with exit code " +
                    $process.ExitCode
                )
            }
        } finally {
            $process.Dispose()
        }
    } finally {
        if ($launcherPath -and (Test-Path -LiteralPath $launcherPath)) {
            Remove-Item -LiteralPath $launcherPath -Force
            $launcherDirectory = Split-Path -Parent $launcherPath
            if (
                $launcherDirectory -and
                (Test-Path -LiteralPath $launcherDirectory)
            ) {
                Remove-Item -LiteralPath $launcherDirectory -Force
            }
        }
        if ($mapping.Drive) {
            & subst.exe "$($mapping.Drive):" /D | Out-Null
        }
    }
}

function New-KeystoreBackup {
    $credentials = Get-ReleaseCredentials
    if (
        (Test-Path -LiteralPath $EncryptedBackupPath) -or
        (Test-Path -LiteralPath $RecoveryPassphraseDpapiPath)
    ) {
        throw "Recovery backup files already exist."
    }
    $keystoreBytes = [IO.File]::ReadAllBytes(
        $credentials.keystorePath
    )
    $keystoreSha256 = Get-Sha256Hex -Bytes $keystoreBytes
    $bundle = [ordered]@{
        schemaVersion = 1
        createdAt = [DateTimeOffset]::UtcNow.ToString("o")
        keystoreFilename = Split-Path -Leaf $credentials.keystorePath
        keystoreType = "PKCS12"
        keystoreSha256 = $keystoreSha256
        keystoreBase64 = [Convert]::ToBase64String($keystoreBytes)
        keyAlias = $credentials.keyAlias
        storePassword = $credentials.storePassword
        keyPassword = $credentials.keyPassword
    } | ConvertTo-Json -Compress
    $plainBundle = [Text.Encoding]::UTF8.GetBytes($bundle)
    $passphrase = New-RecoveryPassphrase
    $envelope = Protect-KeystoreBackup `
        -Plaintext $plainBundle `
        -Passphrase $passphrase
    $passphraseRecord = [ordered]@{
        schemaVersion = 1
        createdAt = [DateTimeOffset]::UtcNow.ToString("o")
        credentialTarget = $RecoveryCredentialTarget
        passphrase = $passphrase
    } | ConvertTo-Json -Compress
    $passphrasePlain = [Text.Encoding]::UTF8.GetBytes(
        $passphraseRecord
    )
    $passphraseCipher = [Security.Cryptography.ProtectedData]::Protect(
        $passphrasePlain,
        $null,
        [Security.Cryptography.DataProtectionScope]::CurrentUser
    )
    try {
        Assert-OutsideRepository -Path $EncryptedBackupPath
        Assert-OutsideRepository -Path $RecoveryPassphraseDpapiPath
        Write-AtomicBytes `
            -Path $EncryptedBackupPath `
            -Bytes $envelope
        Write-AtomicBytes `
            -Path $RecoveryPassphraseDpapiPath `
            -Bytes $passphraseCipher
        [LawLinkReleaseNative]::WriteGenericCredential(
            $RecoveryCredentialTarget,
            "LawLink",
            $passphrase
        )
    } finally {
        [Array]::Clear(
            $plainBundle,
            0,
            $plainBundle.Length
        )
        [Array]::Clear(
            $passphrasePlain,
            0,
            $passphrasePlain.Length
        )
        [Array]::Clear(
            $passphraseCipher,
            0,
            $passphraseCipher.Length
        )
        $passphrase = $null
    }
    Write-Output (
        "AES-256 keystore backup: " +
        $EncryptedBackupPath
    )
    Write-Output (
        "Recovery passphrase storage: DPAPI CurrentUser + " +
        "Windows Credential Manager"
    )
}

function Test-KeystoreBackup {
    $passphrase = Read-RecoveryPassphrase
    $credentials = Get-ReleaseCredentials
    if (-not (Test-Path -LiteralPath $EncryptedBackupPath)) {
        throw "The encrypted keystore backup is missing."
    }
    $envelope = [IO.File]::ReadAllBytes($EncryptedBackupPath)
    $plainBundle = Unprotect-KeystoreBackup `
        -Envelope $envelope `
        -Passphrase $passphrase
    $temporaryDirectory = Join-Path (
        [IO.Path]::GetTempPath()
    ) ("lawlink-dialer-backup-verify-" + [Guid]::NewGuid().ToString("N"))
    New-Item -ItemType Directory -Path $temporaryDirectory |
        Out-Null
    $temporaryKeystore = Join-Path (
        $temporaryDirectory
    ) "release.jks"
    try {
        $bundle = (
            [Text.Encoding]::UTF8.GetString($plainBundle)
        ) | ConvertFrom-Json
        $keystoreBytes = [Convert]::FromBase64String(
            [string]$bundle.keystoreBase64
        )
        [IO.File]::WriteAllBytes($temporaryKeystore, $keystoreBytes)
        $decryptedSha256 = Get-Sha256Hex -Bytes $keystoreBytes
        $currentKeystoreBytes = [IO.File]::ReadAllBytes(
            $credentials.keystorePath
        )
        $currentSha256 = Get-Sha256Hex -Bytes $currentKeystoreBytes
        if (
            $decryptedSha256 -ne [string]$bundle.keystoreSha256 -or
            $decryptedSha256 -ne $currentSha256
        ) {
            throw "Decrypted keystore hash does not match."
        }
        $expectedCertificateSha256 =
            Get-ExpectedReleaseCertificateSha256
        $currentCertificateSha256 = Get-KeytoolCertificateSha256 `
            -KeystorePath $credentials.keystorePath `
            -Alias $credentials.keyAlias `
            -StorePassword $credentials.storePassword
        $decryptedCertificateSha256 = Get-KeytoolCertificateSha256 `
            -KeystorePath $temporaryKeystore `
            -Alias ([string]$bundle.keyAlias) `
            -StorePassword ([string]$bundle.storePassword)
        if (
            $currentCertificateSha256 -ne $expectedCertificateSha256 -or
            $decryptedCertificateSha256 -ne $expectedCertificateSha256
        ) {
            throw "Recovered signing certificate does not match."
        }
        Write-Output (
            "Verified AES-256 keystore backup: " +
            $EncryptedBackupPath
        )
        Write-Output "Verified recovery passphrase storage copies."
        Write-Output "Verified keystore hash and release certificate."
    } finally {
        [Array]::Clear($plainBundle, 0, $plainBundle.Length)
        if (Test-Path -LiteralPath $temporaryDirectory) {
            Remove-Item -LiteralPath $temporaryDirectory `
                -Recurse -Force
        }
        $passphrase = $null
    }
}

switch ($Action) {
    "Build" {
        $credentials = Get-ReleaseCredentials
        Invoke-GradleReleaseBuild -Credentials $credentials
        $credentials = $null
        Write-Output "Release build completed."
    }
    "CreateBackup" {
        New-KeystoreBackup
        Test-KeystoreBackup
    }
    "VerifyBackup" {
        Test-KeystoreBackup
    }
}
