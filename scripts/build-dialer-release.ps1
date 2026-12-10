[CmdletBinding()]
param(
    [ValidateSet(
        "Build",
        "CreateBackup",
        "VerifyBackup",
        "RestoreBackup",
        "ExportRecoveryKit"
    )]
    [string]$Action = "Build",

    [string[]]$VerificationGradleTasks = @(
        "clean",
        "testDebugUnitTest"
    ),

    [string[]]$ReleaseGradleTasks = @(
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

    [string]$RestoreKeystorePath = "",

    [string]$RecoveryPassphraseFile = "",

    [Security.SecureString]$RecoveryPassphrase = $null,

    [string]$RecoveryKitPath = "",

    [string]$RecoveryInstructionsPath = "",

    [switch]$RebuildLocalCredentials,

    [switch]$Force,

    [string]$JavaHome = $env:JAVA_HOME,

    [string]$AndroidSdkRoot = $env:ANDROID_SDK_ROOT
)

$ErrorActionPreference = "Stop"
Add-Type -AssemblyName System.Security
$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
. (Join-Path $PSScriptRoot "dialer-release-drive.ps1")
$releaseCertPath = Join-Path $repoRoot (
    "android\release-cert-sha256.txt"
)
$signingEnvironmentNames = @(
    "KEYSTORE_PATH",
    "STORE_PASSWORD",
    "KEY_PASSWORD",
    "KEY_ALIAS"
)
foreach ($name in $signingEnvironmentNames) {
    [Environment]::SetEnvironmentVariable($name, $null, "Process")
}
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

function Get-SafeSecretPath {
    param(
        [Parameter(Mandatory = $true)][string]$Path,
        [switch]$AllowMissingLeaf
    )

    $absolutePath = [IO.Path]::GetFullPath($Path)
    $repositoryPrefix = $repoRoot.TrimEnd(
        [IO.Path]::DirectorySeparatorChar,
        [IO.Path]::AltDirectorySeparatorChar
    ) + [IO.Path]::DirectorySeparatorChar
    if (
        $absolutePath.TrimEnd(
            [IO.Path]::DirectorySeparatorChar,
            [IO.Path]::AltDirectorySeparatorChar
        ).Equals(
            $repoRoot.TrimEnd(
                [IO.Path]::DirectorySeparatorChar,
                [IO.Path]::AltDirectorySeparatorChar
            ),
            [StringComparison]::OrdinalIgnoreCase
        ) -or
        $absolutePath.StartsWith(
            $repositoryPrefix,
            [StringComparison]::OrdinalIgnoreCase
        )
    ) {
        throw "Signing material must remain outside the Git repository."
    }

    $root = [IO.Path]::GetPathRoot($absolutePath)
    $segments = $absolutePath.Substring($root.Length).Split(
        [IO.Path]::DirectorySeparatorChar,
        [IO.Path]::AltDirectorySeparatorChar
    ) | Where-Object { $_ }
    $current = $root
    for ($index = 0; $index -lt $segments.Count; $index++) {
        $current = Join-Path $current $segments[$index]
        if (-not (Test-Path -LiteralPath $current)) {
            if (-not $AllowMissingLeaf) {
                throw "Secret path component is missing."
            }
            break
        }
        $item = Get-Item -LiteralPath $current -Force
        if (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
            throw "Secret path must not contain symbolic links or junctions."
        }
        if (-not $item.PSIsContainer -and $index -lt $segments.Count - 1) {
            throw "Secret path contains a file in a directory position."
        }
    }
    return $absolutePath
}

function Set-UserOnlyAcl {
    param(
        [Parameter(Mandatory = $true)][string]$Path,
        [switch]$Directory
    )

    $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    $grant = if ($Directory) {
        "*${sid}:(OI)(CI)F"
    } else {
        "*${sid}:F"
    }
    & icacls.exe $Path /inheritance:r /grant:r $grant | Out-Null
    if ($LASTEXITCODE -ne 0) {
        throw "Failed to restrict ACL on a signing artifact."
    }
}

function Read-DpapiJson {
    param([Parameter(Mandatory = $true)][string]$Path)

    $Path = Get-SafeSecretPath -Path $Path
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
    $keystorePath = Get-SafeSecretPath -Path (
        [string]$credentials.keystorePath
    )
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

function Invoke-GradleBuild {
    param(
        [Parameter(Mandatory = $true)][string[]]$Tasks,
        [AllowNull()]$Credentials,
        [string]$AndroidBuildRoot = "",
        $Mapping = $null
    )

    if ($Tasks.Count -eq 0) {
        throw "At least one Gradle task is required."
    }
    foreach ($task in $Tasks) {
        if ($task -notmatch "^[A-Za-z0-9:_-]+$") {
            throw "Invalid Gradle task name."
        }
    }
    if ($AndroidBuildRoot -and $AndroidBuildRoot -notmatch "^[\x00-\x7F]+$") {
        throw "LAWLINK_ANDROID_BUILD_ROOT must be ASCII."
    }
    $ownsMapping = -not $Mapping
    if ($ownsMapping) {
        $Mapping = New-AsciiRepoJunction -RepoRoot $repoRoot
    }
    $launcherPath = $null
    try {
        $gradlew = Join-Path $Mapping.Root "android\gradlew.bat"
        $androidProject = Join-Path $Mapping.Root "android"
        if (-not (Test-Path -LiteralPath $gradlew -PathType Leaf)) {
            throw "Gradle wrapper is missing."
        }
        $gradleTempRoot = Get-AsciiGradleTempRoot `
            -PreferredVolumeRoot "D:\"
        $launcherDirectory = Join-Path (
            [IO.Path]::GetTempPath()
        ) ("lawlink-dialer-gradle-" + [Guid]::NewGuid().ToString("N"))
        New-Item -ItemType Directory -Path $launcherDirectory |
            Out-Null
        $launcherPath = Join-Path $launcherDirectory "run.cmd"
        $launcherText = (
            '@echo off' + "`r`n" +
            'call "{0}" -p "{1}" --no-daemon --console=plain {2}' -f
                $gradlew,
                $androidProject,
                ($Tasks -join " ")
        )
        [IO.File]::WriteAllText(
            $launcherPath,
            $launcherText,
            [Text.Encoding]::ASCII
        )

        $startInfo = New-Object Diagnostics.ProcessStartInfo
        $startInfo.FileName = $env:ComSpec
        $startInfo.Arguments = '/d /s /c ""{0}""' -f $launcherPath
        $startInfo.WorkingDirectory = $androidProject
        $startInfo.UseShellExecute = $false
        $startInfo.EnvironmentVariables["TEMP"] = $gradleTempRoot
        $startInfo.EnvironmentVariables["TMP"] = $gradleTempRoot
        $startInfo.EnvironmentVariables["TMPDIR"] = $gradleTempRoot
        $startInfo.EnvironmentVariables["JAVA_HOME"] = $JavaHome
        $startInfo.EnvironmentVariables["ANDROID_HOME"] =
            $AndroidSdkRoot
        $startInfo.EnvironmentVariables["ANDROID_SDK_ROOT"] =
            $AndroidSdkRoot
        foreach ($name in $signingEnvironmentNames) {
            [void]$startInfo.EnvironmentVariables.Remove($name)
        }
        [void]$startInfo.EnvironmentVariables.Remove(
            "LAWLINK_ANDROID_BUILD_ROOT"
        )
        if ($AndroidBuildRoot) {
            $startInfo.EnvironmentVariables[
                "LAWLINK_ANDROID_BUILD_ROOT"
            ] = $AndroidBuildRoot
        }
        if ($Credentials) {
            $startInfo.EnvironmentVariables["KEYSTORE_PATH"] =
                $Credentials.keystorePath
            $startInfo.EnvironmentVariables["STORE_PASSWORD"] =
                $Credentials.storePassword
            $startInfo.EnvironmentVariables["KEY_PASSWORD"] =
                $Credentials.keyPassword
            $startInfo.EnvironmentVariables["KEY_ALIAS"] =
                $Credentials.keyAlias
        }
        $process = New-Object Diagnostics.Process
        $process.StartInfo = $startInfo
        try {
            if (-not $process.Start()) {
                throw "Failed to start the Gradle release build."
            }
            $process.WaitForExit()
            if ($process.ExitCode -ne 0) {
                throw (
                    "Gradle build failed with exit code " +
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
        if ($ownsMapping -and $Mapping) {
            Remove-AsciiRepoJunction `
                -Mapping $Mapping `
                -RepoRoot $repoRoot
        }
    }
}

function Get-ExactReleaseApkPath {
    param([Parameter(Mandatory = $true)][string]$AndroidBuildRoot)

    $buildRoot = [IO.Path]::GetFullPath($AndroidBuildRoot)
    if ($buildRoot -notmatch "^[\x00-\x7F]+$") {
        throw "LAWLINK_ANDROID_BUILD_ROOT must be ASCII."
    }
    $apkPath = Join-Path $buildRoot (
        "app\outputs\apk\release\app-release.apk"
    )
    if (-not (Test-Path -LiteralPath $apkPath -PathType Leaf)) {
        throw "Gradle did not produce app-release.apk under LAWLINK_ANDROID_BUILD_ROOT."
    }
    return [IO.Path]::GetFullPath($apkPath)
}

function Invoke-DialerReleaseBuild {
    param(
        [Parameter(Mandatory = $true)][string]$AndroidBuildRoot,
        [Parameter(Mandatory = $true)][AllowNull()]$Credentials,
        [Parameter(Mandatory = $true)]$Mapping,
        [string[]]$Tasks = @("assembleRelease")
    )

    if (-not $Credentials) {
        throw "Release signing credentials are required."
    }
    $effectiveTasks = @("clean") + $Tasks | Select-Object -Unique
    if ($effectiveTasks -notcontains "assembleRelease") {
        throw "Release build must include assembleRelease."
    }
    Invoke-GradleBuild `
        -Tasks $effectiveTasks `
        -Credentials $Credentials `
        -AndroidBuildRoot $AndroidBuildRoot `
        -Mapping $Mapping
    $apkPath = Get-ExactReleaseApkPath `
        -AndroidBuildRoot $AndroidBuildRoot
    return Test-SignedReleaseApk -ApkPath $apkPath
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
        $EncryptedBackupPath = Get-SafeSecretPath `
            -Path $EncryptedBackupPath `
            -AllowMissingLeaf
        $RecoveryPassphraseDpapiPath = Get-SafeSecretPath `
            -Path $RecoveryPassphraseDpapiPath `
            -AllowMissingLeaf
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
    $EncryptedBackupPath = Get-SafeSecretPath `
        -Path $EncryptedBackupPath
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

function Invoke-CapturedProcess {
    param(
        [Parameter(Mandatory = $true)][string]$FileName,
        [Parameter(Mandatory = $true)][string]$Arguments,
        [hashtable]$EnvironmentVariables = @{}
    )

    $startInfo = New-Object Diagnostics.ProcessStartInfo
    $startInfo.FileName = $FileName
    $startInfo.Arguments = $Arguments
    $startInfo.WorkingDirectory = $repoRoot
    $startInfo.UseShellExecute = $false
    $startInfo.CreateNoWindow = $true
    $startInfo.RedirectStandardOutput = $true
    $startInfo.RedirectStandardError = $true
    foreach ($name in $EnvironmentVariables.Keys) {
        $startInfo.EnvironmentVariables[$name] =
            [string]$EnvironmentVariables[$name]
    }
    $process = New-Object Diagnostics.Process
    $process.StartInfo = $startInfo
    try {
        if (-not $process.Start()) {
            throw "Failed to start verification process."
        }
        $stdout = $process.StandardOutput.ReadToEnd()
        $stderr = $process.StandardError.ReadToEnd()
        $process.WaitForExit()
        return [pscustomobject]@{
            ExitCode = $process.ExitCode
            StdOut = $stdout
            StdErr = $stderr
        }
    } finally {
        $process.Dispose()
    }
}

function Sync-CapacitorWebAssets {
    $capacitorCommand = Join-Path (
        $repoRoot
    ) "node_modules\.bin\cap.cmd"
    if (-not (Test-Path -LiteralPath $capacitorCommand -PathType Leaf)) {
        throw "Capacitor CLI is missing from node_modules."
    }
    Write-Output "Synchronizing Capacitor web assets."
    $sync = Invoke-CapturedProcess `
        -FileName $capacitorCommand `
        -Arguments "sync android"
    $syncOutput = $sync.StdOut + $sync.StdErr
    if ($syncOutput.Trim()) {
        Write-Output $syncOutput.TrimEnd()
    }
    if ($sync.ExitCode -ne 0) {
        throw "Capacitor web asset synchronization failed."
    }
}

function Get-LatestBuildToolsDirectory {
    $buildToolsRoot = Join-Path $AndroidSdkRoot "build-tools"
    $directory = Get-ChildItem -LiteralPath $buildToolsRoot -Directory |
        Sort-Object {
            try {
                [version]$_.Name
            } catch {
                [version]"0.0"
            }
        } -Descending |
        Select-Object -First 1
    if (-not $directory) {
        throw "Android build-tools are missing."
    }
    return $directory.FullName
}

function New-EmptyAsciiDirectory {
    param(
        [Parameter(Mandatory = $true)][string]$Prefix,
        [string]$PreferredVolumeRoot = ""
    )

    $bases = @()
    if ($PreferredVolumeRoot) {
        $bases += $PreferredVolumeRoot
    }
    $bases += [IO.Path]::GetTempPath()
    $bases += (Join-Path $env:USERPROFILE ".lawlink\builds")
    foreach ($base in $bases) {
        if ($base -notmatch "^[\x00-\x7F]+$") {
            continue
        }
        if (-not (Test-Path -LiteralPath $base)) {
            New-Item -ItemType Directory -Path $base -Force |
                Out-Null
        }
        $path = Join-Path $base (
            "$Prefix-" + [Guid]::NewGuid().ToString("N")
        )
        [void][IO.Directory]::CreateDirectory($path)
        if (
            [IO.Directory]::EnumerateFileSystemEntries($path).GetEnumerator().
                MoveNext()
        ) {
            throw "Fresh ASCII build directory is not empty."
        }
        return $path
    }
    throw "No empty ASCII build directory root is available."
}

function Test-SignedReleaseApk {
    param([Parameter(Mandatory = $true)][string]$ApkPath)
    $apkPath = [IO.Path]::GetFullPath($ApkPath)
    if ($apkPath -notmatch "^[\x00-\x7F]+$") {
        throw "Release APK path must be ASCII."
    }
    if (-not (Test-Path -LiteralPath $apkPath -PathType Leaf)) {
        throw "Release APK is missing."
    }
    $buildTools = Get-LatestBuildToolsDirectory
    $aapt = Join-Path $buildTools "aapt.exe"
    $apksignerJar = Join-Path $buildTools "lib\apksigner.jar"
    if (-not (Test-Path -LiteralPath $apksignerJar -PathType Leaf)) {
        $apksignerJar = Join-Path $buildTools "apksigner.jar"
    }
    if (
        -not (Test-Path -LiteralPath $aapt -PathType Leaf) -or
        -not (Test-Path -LiteralPath $apksignerJar -PathType Leaf)
    ) {
        throw "aapt or apksigner.jar is missing."
    }

    $badging = Invoke-CapturedProcess `
        -FileName $aapt `
        -Arguments ('dump badging "{0}"' -f $apkPath)
    $badgingText = $badging.StdOut + $badging.StdErr
    if (
        $badging.ExitCode -ne 0 -or
        $badgingText -notmatch "package: name='cn\.hlhlawyer\.lawlink\.dialer' versionCode='5' versionName='1\.4'"
    ) {
        throw "Release APK metadata does not match App 1.4."
    }
    if ($badgingText -match "(?m)^application-debuggable$") {
        throw "Release APK is debuggable."
    }

    $java = Join-Path $JavaHome "bin\java.exe"
    $signerArguments = (
        '-Xmx1024M -Xss1m -jar "{0}" ' +
        'verify --verbose --print-certs "{1}"'
    ) -f $apksignerJar, $apkPath
    $signer = Invoke-CapturedProcess `
        -FileName $java `
        -Arguments $signerArguments
    $signerText = $signer.StdOut + $signer.StdErr
    if ($signer.ExitCode -ne 0) {
        throw "Release APK signature does not verify."
    }
    if (
        $signerText -notmatch "v1 scheme[^:]*:\s*true" -or
        $signerText -notmatch "v2 scheme[^:]*:\s*true"
    ) {
        throw "Release APK is missing v1/v2 signatures."
    }
    $signerCount = [regex]::Match(
        $signerText,
        "Number of signers:\s*(\d+)"
    ).Groups[1].Value
    if ($signerCount -ne "1") {
        throw "Release APK must have exactly one signer."
    }
    $certificateSha256 = [regex]::Match(
        $signerText,
        "certificate SHA-256 digest:\s*([0-9a-f]+)"
    ).Groups[1].Value.ToLowerInvariant()
    if (
        $certificateSha256 -ne
        (Get-ExpectedReleaseCertificateSha256)
    ) {
        throw "Release APK certificate does not match."
    }
    return [pscustomobject]@{
        apkPath = $apkPath
        certificateSha256 = $certificateSha256
        size = (Get-Item -LiteralPath $apkPath).Length
        sha256 = Get-FileSha256Hex -Path $apkPath
    }
}

function ConvertFrom-SecureStringPlaintext {
    param(
        [Parameter(Mandatory = $true)]
        [Security.SecureString]$SecureString
    )

    $pointer = [IntPtr]::Zero
    try {
        $pointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR(
            $SecureString
        )
        return [Runtime.InteropServices.Marshal]::PtrToStringBSTR(
            $pointer
        )
    } finally {
        if ($pointer -ne [IntPtr]::Zero) {
            [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($pointer)
        }
    }
}

function Read-RestorePassphrase {
    if (
        $RecoveryPassphraseFile -and
        $null -ne $RecoveryPassphrase
    ) {
        throw "Provide only one recovery passphrase source."
    }
    if ($RecoveryPassphraseFile) {
        $safeFile = Get-SafeSecretPath -Path $RecoveryPassphraseFile
        if (-not (Test-Path -LiteralPath $safeFile -PathType Leaf)) {
            throw "Recovery passphrase file is missing."
        }
        $contents = [IO.File]::ReadAllText($safeFile)
        $match = [regex]::Match(
            $contents,
            "(?im)^RECOVERY_PASSPHRASE=([A-Za-z0-9_-]+)\s*$"
        )
        $passphrase = if ($match.Success) {
            $match.Groups[1].Value
        } else {
            $contents.Trim()
        }
    } elseif ($null -ne $RecoveryPassphrase) {
        $passphrase = ConvertFrom-SecureStringPlaintext `
            -SecureString $RecoveryPassphrase
    } else {
        $passphrase = ConvertFrom-SecureStringPlaintext `
            -SecureString (Read-Host `
                -Prompt "Recovery passphrase" `
                -AsSecureString)
    }
    if ([string]::IsNullOrWhiteSpace($passphrase) -or $passphrase.Length -lt 32) {
        throw "Recovery passphrase is missing or too short."
    }
    return $passphrase
}

function Export-RecoveryKit {
    if (-not $RecoveryKitPath) {
        throw "-RecoveryKitPath is required for ExportRecoveryKit."
    }
    if (-not $RecoveryInstructionsPath) {
        $kitParent = Split-Path -Parent $RecoveryKitPath
        $kitLeaf = Split-Path -Leaf $RecoveryKitPath
        $RecoveryInstructionsPath = Join-Path $kitParent (
            "$kitLeaf-passphrase"
        )
    }
    $EncryptedBackupPath = Get-SafeSecretPath `
        -Path $EncryptedBackupPath
    if (
        -not (Test-Path -LiteralPath $EncryptedBackupPath -PathType Leaf)
    ) {
        throw "The encrypted keystore backup is missing."
    }
    $RecoveryKitPath = Get-SafeSecretPath `
        -Path $RecoveryKitPath `
        -AllowMissingLeaf
    $RecoveryInstructionsPath = Get-SafeSecretPath `
        -Path $RecoveryInstructionsPath `
        -AllowMissingLeaf
    $kitPrefix = $RecoveryKitPath.TrimEnd(
        [IO.Path]::DirectorySeparatorChar,
        [IO.Path]::AltDirectorySeparatorChar
    ) + [IO.Path]::DirectorySeparatorChar
    $instructionsPrefix = $RecoveryInstructionsPath.TrimEnd(
        [IO.Path]::DirectorySeparatorChar,
        [IO.Path]::AltDirectorySeparatorChar
    ) + [IO.Path]::DirectorySeparatorChar
    if (
        $kitPrefix.StartsWith(
            $instructionsPrefix,
            [StringComparison]::OrdinalIgnoreCase
        ) -or
        $instructionsPrefix.StartsWith(
            $kitPrefix,
            [StringComparison]::OrdinalIgnoreCase
        )
    ) {
        throw "AES bundle and passphrase instructions must use separate directories."
    }
    if (
        (Test-Path -LiteralPath $RecoveryKitPath) -or
        (Test-Path -LiteralPath $RecoveryInstructionsPath)
    ) {
        throw "Recovery kit destination already exists."
    }
    $passphrase = Read-RecoveryPassphrase
    $backupBytes = $null
    $instructionsBytes = $null
    $verificationPlain = $null
    try {
        $backupBytes = [IO.File]::ReadAllBytes($EncryptedBackupPath)
        $verificationPlain = Unprotect-KeystoreBackup `
            -Envelope $backupBytes `
            -Passphrase $passphrase
        [Array]::Clear(
            $verificationPlain,
            0,
            $verificationPlain.Length
        )
        $verificationPlain = $null
        New-Item -ItemType Directory -Path $RecoveryKitPath | Out-Null
        Set-UserOnlyAcl -Path $RecoveryKitPath -Directory
        $kitBackupPath = Join-Path $RecoveryKitPath (
            "lawlink-dialer-release-keystore.aes256"
        )
        Write-AtomicBytes -Path $kitBackupPath -Bytes $backupBytes
        Set-UserOnlyAcl -Path $kitBackupPath

        $hashLines = @(
            "$(Get-FileSha256Hex -Path $kitBackupPath)  lawlink-dialer-release-keystore.aes256"
        ) -join "`r`n"
        $hashPath = Join-Path $RecoveryKitPath "SHA256SUMS.txt"
        Write-AtomicBytes `
            -Path $hashPath `
            -Bytes ([Text.Encoding]::UTF8.GetBytes(
                $hashLines + "`r`n"
            ))
        Set-UserOnlyAcl -Path $hashPath

        New-Item `
            -ItemType Directory `
            -Path $RecoveryInstructionsPath |
            Out-Null
        Set-UserOnlyAcl -Path $RecoveryInstructionsPath -Directory
        $instructionsPath = Join-Path $RecoveryInstructionsPath (
            "RECOVERY-INSTRUCTIONS.txt"
        )
        $instructions = @"
LawLink Dialer Release Recovery Kit
CreatedAtUtc: $([DateTimeOffset]::UtcNow.ToString("o"))
EncryptedBackup: $kitBackupPath
RECOVERY_PASSPHRASE=$passphrase

One-time handling:
1. Move the AES bundle directory and this passphrase directory into the enterprise password vault as separate channels.
2. Restrict access to authorized release custodians.
3. Delete the local copy after the vault import is verified.

Restore verification command:
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/build-dialer-release.ps1 -Action RestoreBackup -EncryptedBackupPath "$kitBackupPath" -RecoveryPassphraseFile "$instructionsPath" -RestoreKeystorePath <outside-repo>\lawlink-dialer-restored.jks
"@
        $instructionsBytes = [Text.Encoding]::UTF8.GetBytes(
            $instructions
        )
        Write-AtomicBytes `
            -Path $instructionsPath `
            -Bytes $instructionsBytes
        Set-UserOnlyAcl -Path $instructionsPath
        Write-Output "AES recovery bundle path:"
        Write-Output $RecoveryKitPath
        Write-Output "Recovery passphrase instructions path:"
        Write-Output $RecoveryInstructionsPath
    } catch {
        if (Test-Path -LiteralPath $RecoveryKitPath) {
            [IO.Directory]::Delete($RecoveryKitPath, $true)
        }
        if (Test-Path -LiteralPath $RecoveryInstructionsPath) {
            [IO.Directory]::Delete($RecoveryInstructionsPath, $true)
        }
        throw
    } finally {
        if ($backupBytes) {
            [Array]::Clear($backupBytes, 0, $backupBytes.Length)
        }
        if ($verificationPlain) {
            [Array]::Clear(
                $verificationPlain,
                0,
                $verificationPlain.Length
            )
        }
        if ($instructionsBytes) {
            [Array]::Clear(
                $instructionsBytes,
                0,
                $instructionsBytes.Length
            )
        }
        $passphrase = $null
    }
}

function Write-RestoredDpapiCredential {
    param(
        [Parameter(Mandatory = $true)][string]$Path,
        [Parameter(Mandatory = $true)][string]$KeystorePath,
        [Parameter(Mandatory = $true)][string]$KeyAlias,
        [Parameter(Mandatory = $true)][string]$StorePassword,
        [Parameter(Mandatory = $true)][string]$KeyPassword
    )

    $Path = Get-SafeSecretPath -Path $Path -AllowMissingLeaf
    if ((Test-Path -LiteralPath $Path) -and -not $Force) {
        throw "DPAPI credential target exists; use -Force explicitly."
    }
    $record = [ordered]@{
        schemaVersion = 1
        createdAt = [DateTimeOffset]::UtcNow.ToString("o")
        keystorePath = $KeystorePath
        keystoreType = "PKCS12"
        keyAlias = $KeyAlias
        storePassword = $StorePassword
        keyPassword = $KeyPassword
    } | ConvertTo-Json -Compress
    $plain = [Text.Encoding]::UTF8.GetBytes($record)
    $cipher = $null
    try {
        $cipher = [Security.Cryptography.ProtectedData]::Protect(
            $plain,
            $null,
            [Security.Cryptography.DataProtectionScope]::CurrentUser
        )
        $directory = Split-Path -Parent $Path
        if (-not (Test-Path -LiteralPath $directory)) {
            New-Item -ItemType Directory -Path $directory |
                Out-Null
            Set-UserOnlyAcl -Path $directory -Directory
        }
        Write-AtomicBytes -Path $Path -Bytes $cipher
        Set-UserOnlyAcl -Path $Path
        $readBack = Read-DpapiJson -Path $Path
        if (
            [string]$readBack.keystorePath -ne $KeystorePath -or
            [string]$readBack.keyAlias -ne $KeyAlias
        ) {
            throw "Rebuilt DPAPI credential did not verify."
        }
        return $Path
    } finally {
        [Array]::Clear($plain, 0, $plain.Length)
        if ($cipher) {
            [Array]::Clear($cipher, 0, $cipher.Length)
        }
    }
}

function Restore-KeystoreBackup {
    if (-not $RestoreKeystorePath) {
        throw "-RestoreKeystorePath is required for RestoreBackup."
    }
    $restorePassphrase = Read-RestorePassphrase
    $EncryptedBackupPath = Get-SafeSecretPath `
        -Path $EncryptedBackupPath
    $RestoreKeystorePath = Get-SafeSecretPath `
        -Path $RestoreKeystorePath `
        -AllowMissingLeaf
    if (
        (Test-Path -LiteralPath $RestoreKeystorePath) -and
        -not $Force
    ) {
        throw "Restore target already exists; use -Force explicitly."
    }
    $envelope = [IO.File]::ReadAllBytes($EncryptedBackupPath)
    $plainBundle = Unprotect-KeystoreBackup `
        -Envelope $envelope `
        -Passphrase $restorePassphrase
    $keystoreBytes = $null
    try {
        $bundle = (
            [Text.Encoding]::UTF8.GetString($plainBundle)
        ) | ConvertFrom-Json
        foreach ($property in @(
            "keystoreSha256",
            "keystoreBase64",
            "keystoreType",
            "keyAlias",
            "storePassword",
            "keyPassword"
        )) {
            if (
                -not (
                    $bundle.PSObject.Properties.Name -contains $property
                ) -or
                [string]::IsNullOrWhiteSpace([string]$bundle.$property)
            ) {
                throw "Recovery bundle is incomplete."
            }
        }
        if ([string]$bundle.keystoreType -ne "PKCS12") {
            throw "Recovery bundle has an unsupported keystore type."
        }
        $keystoreBytes = [Convert]::FromBase64String(
            [string]$bundle.keystoreBase64
        )
        $restoredSha256 = Get-Sha256Hex -Bytes $keystoreBytes
        if ($restoredSha256 -ne [string]$bundle.keystoreSha256) {
            throw "Recovery bundle keystore hash does not match."
        }
        $restoreDirectory = Split-Path -Parent $RestoreKeystorePath
        if (-not (Test-Path -LiteralPath $restoreDirectory)) {
            New-Item -ItemType Directory -Path $restoreDirectory |
                Out-Null
            Set-UserOnlyAcl -Path $restoreDirectory -Directory
        }
        Write-AtomicBytes `
            -Path $RestoreKeystorePath `
            -Bytes $keystoreBytes
        Set-UserOnlyAcl -Path $RestoreKeystorePath
        $restoredCertificateSha256 = Get-KeytoolCertificateSha256 `
            -KeystorePath $RestoreKeystorePath `
            -Alias ([string]$bundle.keyAlias) `
            -StorePassword ([string]$bundle.storePassword)
        $pinnedCertificateSha256 =
            Get-ExpectedReleaseCertificateSha256
        if (
            $restoredCertificateSha256 -ne
            $pinnedCertificateSha256
        ) {
            throw "Recovered keystore certificate does not match."
        }

        $recoveredCredentials = [pscustomobject]@{
            keystorePath = $RestoreKeystorePath
            storePassword = [string]$bundle.storePassword
            keyPassword = [string]$bundle.keyPassword
            keyAlias = [string]$bundle.keyAlias
        }
        $localVolumeRoot = Get-LocalFixedVolumeRoot `
            -PreferredRoot "D:\"
        $restoreBuildRoot = New-EmptyAsciiDirectory `
            -Prefix "LawLinkRestoreBuild" `
            -PreferredVolumeRoot $localVolumeRoot
        $restoreOutputRoot = New-EmptyAsciiDirectory `
            -Prefix "LawLinkRestoreOutput" `
            -PreferredVolumeRoot $localVolumeRoot
        $restoreMapping = New-AsciiRepoJunction -RepoRoot $repoRoot
        try {
            $verification = Invoke-DialerReleaseBuild `
                -AndroidBuildRoot $restoreBuildRoot `
                -Credentials $recoveredCredentials `
                -Mapping $restoreMapping
        } finally {
            Remove-AsciiRepoJunction `
                -Mapping $restoreMapping `
                -RepoRoot $repoRoot
        }
        if (
            $verification.certificateSha256 -ne
            $restoredCertificateSha256 -or
            $verification.certificateSha256 -ne
            $pinnedCertificateSha256
        ) {
            throw "Fresh APK certificate does not match recovered and pinned certificates."
        }
        $freshApkBytes = [IO.File]::ReadAllBytes($verification.apkPath)
        $restoredApkCopyPath = Join-Path $restoreOutputRoot (
            "lawlink-dialer-restored-v5.apk"
        )
        try {
            Write-AtomicBytes `
                -Path $restoredApkCopyPath `
                -Bytes $freshApkBytes
            Set-UserOnlyAcl -Path $restoredApkCopyPath
        } finally {
            [Array]::Clear(
                $freshApkBytes,
                0,
                $freshApkBytes.Length
            )
        }
        $rebuiltCredentialPath = $null
        if ($RebuildLocalCredentials) {
            $rebuiltCredentialPath = Write-RestoredDpapiCredential `
                -Path $CredentialPath `
                -KeystorePath $RestoreKeystorePath `
                -KeyAlias ([string]$bundle.keyAlias) `
                -StorePassword ([string]$bundle.storePassword) `
                -KeyPassword ([string]$bundle.keyPassword)
        }
        Write-Output "Restored keystore verified:"
        Write-Output $RestoreKeystorePath
        Write-Output "Fresh ASCII build root:"
        Write-Output $restoreBuildRoot
        Write-Output "Fresh APK:"
        Write-Output $verification.apkPath
        Write-Output "Retained APK copy:"
        Write-Output $restoredApkCopyPath
        Write-Output ("APK SHA256: " + $verification.sha256)
        Write-Output "Recovered fresh assembleRelease APK verified."
        Write-Output (
            "Certificate SHA256: " +
            $verification.certificateSha256
        )
        if ($rebuiltCredentialPath) {
            Write-Output "Rebuilt DPAPI credential:"
            Write-Output $rebuiltCredentialPath
        }
    } finally {
        if ($keystoreBytes) {
            [Array]::Clear($keystoreBytes, 0, $keystoreBytes.Length)
        }
        [Array]::Clear($plainBundle, 0, $plainBundle.Length)
        $restorePassphrase = $null
    }
}

switch ($Action) {
    "Build" {
        if ($ReleaseGradleTasks -notcontains "assembleRelease") {
            throw "Build must include assembleRelease."
        }
        if ($VerificationGradleTasks -notcontains "clean") {
            throw "Verification build must include clean."
        }
        Sync-CapacitorWebAssets
        $localVolumeRoot = Get-LocalFixedVolumeRoot `
            -PreferredRoot "D:\"
        $buildRoot = New-EmptyAsciiDirectory `
            -Prefix "LawLinkBuild" `
            -PreferredVolumeRoot $localVolumeRoot
        $buildMapping = New-AsciiRepoJunction -RepoRoot $repoRoot
        try {
            Write-Output "Running unprivileged verification Gradle."
            Invoke-GradleBuild `
                -Tasks $VerificationGradleTasks `
                -Credentials $null `
                -AndroidBuildRoot $buildRoot `
                -Mapping $buildMapping
            $credentials = Get-ReleaseCredentials
            try {
                Write-Output "Running isolated release signing Gradle."
                $verification = Invoke-DialerReleaseBuild `
                    -AndroidBuildRoot $buildRoot `
                    -Credentials $credentials `
                    -Mapping $buildMapping `
                    -Tasks $ReleaseGradleTasks
            } finally {
                $credentials = $null
            }
        } finally {
            Remove-AsciiRepoJunction `
                -Mapping $buildMapping `
                -RepoRoot $repoRoot
        }
        Write-Output "ASCII build root:"
        Write-Output $buildRoot
        Write-Output "Release APK:"
        Write-Output $verification.apkPath
        Write-Output ("APK SHA256: " + $verification.sha256)
        Write-Output (
            "Certificate SHA256: " +
            $verification.certificateSha256
        )
        Write-Output "Release build completed."
    }
    "CreateBackup" {
        New-KeystoreBackup
        Test-KeystoreBackup
    }
    "VerifyBackup" {
        Test-KeystoreBackup
    }
    "RestoreBackup" {
        Restore-KeystoreBackup
    }
    "ExportRecoveryKit" {
        Export-RecoveryKit
    }
}
