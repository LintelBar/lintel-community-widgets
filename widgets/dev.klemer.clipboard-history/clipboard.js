// @ts-check
// Comandos PowerShell usados pelo widget (requer script.trust: "full").
// Os arquivos completos ficam em %LOCALAPPDATA%\Lintel\clipboard-history\<hash>.txt|.png

const PREAMBLE = [
  "$ErrorActionPreference='Stop'",
  "[Console]::OutputEncoding=[Text.Encoding]::UTF8",
  "Add-Type -AssemblyName System.Windows.Forms,System.Drawing",
  "$d=Join-Path $env:LOCALAPPDATA 'Lintel\\clipboard-history'",
  "New-Item -ItemType Directory -Force -Path $d | Out-Null",
  "$C=[Windows.Forms.Clipboard]"
].join("\n");

/** @param {boolean} images */
export function captureScript(images) {
  return PREAMBLE + "\n" + [
    "$sha=[Security.Cryptography.SHA256]::Create()",
    "function Get-Hash16($b){ ([BitConverter]::ToString($sha.ComputeHash($b))).Replace('-','').Substring(0,16).ToLower() }",
    "if($C::ContainsText()){",
    "  $t=$C::GetText()",
    "  if($t.Trim().Length -eq 0){ @{kind='none'} | ConvertTo-Json -Compress; exit }",
    "  $b=[Text.Encoding]::UTF8.GetBytes($t); $h=Get-Hash16 $b; $p=Join-Path $d ($h+'.txt')",
    "  if(-not (Test-Path -LiteralPath $p)){ [IO.File]::WriteAllBytes($p,$b) }",
    "  $pv=($t -replace '\\s+',' ').Trim(); if($pv.Length -gt 160){ $pv=$pv.Substring(0,160) }",
    "  @{kind='text';hash=$h;preview=$pv;length=$t.Length} | ConvertTo-Json -Compress",
    "} elseif(" + (images ? "$true" : "$false") + " -and $C::ContainsImage()){",
    "  $i=$C::GetImage(); $m=New-Object IO.MemoryStream",
    "  $i.Save($m,[Drawing.Imaging.ImageFormat]::Png); $b=$m.ToArray(); $h=Get-Hash16 $b",
    "  $p=Join-Path $d ($h+'.png')",
    "  if(-not (Test-Path -LiteralPath $p)){ [IO.File]::WriteAllBytes($p,$b) }",
    "  @{kind='image';hash=$h;width=$i.Width;height=$i.Height} | ConvertTo-Json -Compress",
    "} else { @{kind='none'} | ConvertTo-Json -Compress }"
  ].join("\n");
}

/** @param {string} hash @param {"text"|"image"} kind */
export function restoreScript(hash, kind) {
  const file = "(Join-Path $d '" + hash + (kind === "image" ? ".png" : ".txt") + "')";
  const body = kind === "image"
    ? "$i=[Drawing.Image]::FromFile(" + file + "); $C::SetImage($i); $i.Dispose()"
    : "$C::SetText([IO.File]::ReadAllText(" + file + ",[Text.Encoding]::UTF8))";
  return PREAMBLE + "\n" + body;
}

/** @param {string[]} hashes */
export function deleteScript(hashes) {
  const list = hashes.map((h) => "'" + h + "'").join(",");
  return PREAMBLE + "\nforeach($h in @(" + list + ")){ Get-ChildItem -LiteralPath $d -Filter ($h+'.*') | Remove-Item -Force -ErrorAction SilentlyContinue }";
}

/** @param {any} ctx @param {string} script */
export async function runPs(ctx, script) {
  return ctx.process.run(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-STA", "-ExecutionPolicy", "Bypass", "-Command", script],
    { timeoutMs: 8000 }
  );
}
