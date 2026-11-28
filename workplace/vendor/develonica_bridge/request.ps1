param(
  [Parameter(Mandatory = $true)][string]$Base,
  [Parameter(Mandatory = $true)][string]$Path,
  [string]$Method = 'GET',
  [string]$BodyJson = ''
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12 -bor [Net.SecurityProtocolType]::Tls11

$user = $env:DEV_USER
$pass = $env:DEV_PASS
if (-not $user -or -not $pass) {
  Write-Output '{"error":"no DEV_USER/DEV_PASS"}'
  exit 2
}

$pair = $user + ':' + $pass
$b64 = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($pair))
$headers = @{ Authorization = 'Basic ' + $b64; Accept = 'application/json' }
$uri = $Base.TrimEnd('/') + $Path

function Read-Utf8($response) {
  $stream = $response.RawContentStream
  if ($null -eq $stream) { return [string]$response.Content }
  $bytes = $stream.ToArray()
  return [Text.Encoding]::UTF8.GetString($bytes)
}

try {
  $params = @{ Uri = $uri; Method = $Method; Headers = $headers; UseBasicParsing = $true; TimeoutSec = 60 }
  if ($BodyJson) {
    $params.Body = [Text.Encoding]::UTF8.GetBytes($BodyJson)
    $params.ContentType = 'application/json; charset=utf-8'
  }
  $response = Invoke-WebRequest @params
  $content = Read-Utf8 $response
  if (-not $content) {
    Write-Output ('{"ok":true,"status":' + [int]$response.StatusCode + '}')
  } else {
    Write-Output $content
  }
} catch {
  $code = 0
  $body = ''
  if ($_.Exception.Response) {
    $code = [int]$_.Exception.Response.StatusCode
    try { $body = Read-Utf8 $_.Exception.Response } catch { $body = '' }
  }
  $err = @{ error = ('HTTP ' + $code); message = $_.Exception.Message; body = $body }
  Write-Output ($err | ConvertTo-Json -Compress)
  exit 1
}
