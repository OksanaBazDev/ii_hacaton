# Генерация PNG/ICO для crates/mr-app/icons (Windows RC 3.00).
$ErrorActionPreference = "Stop"
$iconsDir = Join-Path $PSScriptRoot "..\crates\mr-app\icons"
Add-Type -AssemblyName System.Drawing

function New-SquarePng([int]$size, [string]$path) {
  $bmp = New-Object System.Drawing.Bitmap $size, $size
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.Clear([System.Drawing.Color]::FromArgb(255, 45, 120, 200))
  $bmp.Save($path, [System.Drawing.Imaging.ImageFormat]::Png)
  $g.Dispose(); $bmp.Dispose()
}

New-SquarePng 32 (Join-Path $iconsDir "32x32.png")
New-SquarePng 128 (Join-Path $iconsDir "128x128.png")
New-SquarePng 256 (Join-Path $iconsDir "icon.png")
Copy-Item (Join-Path $iconsDir "icon.png") (Join-Path $iconsDir "128x128@2x.png")

$bmp32 = New-Object System.Drawing.Bitmap 32, 32
$g = [System.Drawing.Graphics]::FromImage($bmp32)
$g.Clear([System.Drawing.Color]::FromArgb(255, 45, 120, 200))
$g.Dispose()
$icon = [System.Drawing.Icon]::FromHandle($bmp32.GetHicon())
$fs = [System.IO.File]::Create((Join-Path $iconsDir "icon.ico"))
try { $icon.Save($fs) } finally { $fs.Close(); $bmp32.Dispose() }
Write-Host "Icons written to $iconsDir"
