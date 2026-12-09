param(
  [Parameter(Mandatory = $true)]
  [ValidateSet("stage-inner", "apply-inner", "apply-installer")]
  [string]$Action,

  [Parameter(Mandatory = $true)]
  [ValidateSet("windows-x64", "windows-arm64")]
  [string]$Target,

  [string]$Version,
  [string]$StageDir,
  [string]$SignedDir,
  [ValidateSet("test-signing", "release-signing")]
  [string]$SigningPolicy = "test-signing"
)

$ErrorActionPreference = "Stop"

$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..\..\..")).Path
if (-not $Version) {
  $PackageJson = Get-Content (Join-Path $RepoRoot "package.json") -Raw | ConvertFrom-Json
  $Version = $PackageJson.version
}

$RustTarget = if ($Target -eq "windows-arm64") { "aarch64-pc-windows-msvc" } else { "x86_64-pc-windows-msvc" }
$ReleaseDir = Join-Path $RepoRoot "build\release\$Version\$Target"
$PayloadRoot = Join-Path $ReleaseDir "payload"

# All 7 self-built open-source Rust executables shipped on Windows.
$InnerExecutables = @(
  @{ Relative = "bin\codexhost.exe";             CargoDir = "target\$RustTarget\release";                          Name = "codexhost.exe" },
  @{ Relative = "bin\codexhost-start.exe";       CargoDir = "target\$RustTarget\release";                          Name = "codexhost-start.exe" },
  @{ Relative = "libexec\codexhost-shim.exe";    CargoDir = "target\$RustTarget\release";                          Name = "codexhost-shim.exe" },
  @{ Relative = "libexec\codexhost-node-repl.exe"; CargoDir = "target\$RustTarget\release";                        Name = "codexhost-node-repl.exe" },
  @{ Relative = "libexec\codexhost-screenshot.exe"; CargoDir = "target\$RustTarget\release";                       Name = "codexhost-screenshot.exe" },
  @{ Relative = "libexec\codexhost-updater.exe"; CargoDir = "target\$RustTarget\release";                          Name = "codexhost-updater.exe" },
  @{ Relative = "libexec\codexhost-shell.exe";   CargoDir = "apps\desktop-shell\src-tauri\target\$RustTarget\release"; Name = "codexhost-shell.exe" }
)

function Assert-SignedExecutable {
  param(
    [Parameter(Mandatory = $true)][string]$FilePath,
    [Parameter(Mandatory = $true)][string]$Policy
  )

  if (-not (Test-Path -PathType Leaf $FilePath)) {
    throw "Signed executable not found: $FilePath"
  }

  $Sig = Get-AuthenticodeSignature -FilePath $FilePath
  if ($null -eq $Sig.SignerCertificate) {
    throw "Executable is missing a signer certificate: $FilePath (Status=$($Sig.Status))"
  }
  if ($Sig.Status -eq "NotSigned" -or $Sig.Status -eq "HashMismatch") {
    throw "Executable signature invalid: $FilePath (Status=$($Sig.Status), Message=$($Sig.StatusMessage))"
  }

  $Subject = $Sig.SignerCertificate.Subject
  if ($Policy -eq "release-signing") {
    if ($Sig.Status -ne "Valid") {
      throw "Release signature is not trusted/valid: $FilePath (Status=$($Sig.Status), Subject=$Subject, Message=$($Sig.StatusMessage))"
    }
    if ($Subject -notmatch "SignPath Foundation") {
      throw "Unexpected release signer subject for ${FilePath}: $Subject"
    }
  } else {
    if ($Subject -notmatch "CodexHost \[OSS\]") {
      throw "Unexpected test signer subject for ${FilePath}: $Subject"
    }
  }

  Write-Host "Verified [$Policy] $FilePath -> Status=$($Sig.Status), Subject=$Subject"
}

switch ($Action) {
  "stage-inner" {
    if (-not $StageDir) { throw "-StageDir is required for stage-inner" }
    if (Test-Path $StageDir) { Remove-Item -Recurse -Force $StageDir }
    New-Item -ItemType Directory -Force $StageDir | Out-Null

    foreach ($Entry in $InnerExecutables) {
      $Source = Join-Path $PayloadRoot $Entry.Relative
      if (-not (Test-Path -PathType Leaf $Source)) {
        throw "Expected inner Windows executable missing from payload: $Source"
      }
      $Destination = Join-Path $StageDir $Entry.Relative
      New-Item -ItemType Directory -Force (Split-Path -Parent $Destination) | Out-Null
      Copy-Item -Path $Source -Destination $Destination -Force
    }
    Write-Host "Staged $($InnerExecutables.Count) Windows executables for SignPath in $StageDir"
  }

  "apply-inner" {
    if (-not $SignedDir) { throw "-SignedDir is required for apply-inner" }
    foreach ($Entry in $InnerExecutables) {
      $SignedFile = Join-Path $SignedDir $Entry.Relative
      Assert-SignedExecutable -FilePath $SignedFile -Policy $SigningPolicy

      $PayloadDest = Join-Path $PayloadRoot $Entry.Relative
      Copy-Item -Path $SignedFile -Destination $PayloadDest -Force

      $CargoDest = Join-Path (Join-Path $RepoRoot $Entry.CargoDir) $Entry.Name
      if (Test-Path -PathType Leaf $CargoDest) {
        Copy-Item -Path $SignedFile -Destination $CargoDest -Force
      }
    }
    Write-Host "Applied and verified $($InnerExecutables.Count) signed Windows executables"
  }

  "apply-installer" {
    if (-not $SignedDir) { throw "-SignedDir is required for apply-installer" }
    $InstallerName = "codexhost-$Version-$Target.exe"
    $SignedInstaller = Get-ChildItem -Path $SignedDir -Recurse -Filter $InstallerName -File | Select-Object -First 1
    if ($null -eq $SignedInstaller) {
      throw "Signed installer '$InstallerName' not found under $SignedDir"
    }
    Assert-SignedExecutable -FilePath $SignedInstaller.FullName -Policy $SigningPolicy

    $InstallerDest = Join-Path $ReleaseDir $InstallerName
    Copy-Item -Path $SignedInstaller.FullName -Destination $InstallerDest -Force
    Write-Host "Applied and verified signed Windows installer: $InstallerDest"
  }
}
