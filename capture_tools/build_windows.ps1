# Builds dist\irpaint-capture.exe, which needs nothing installed on the PC that runs it.
# Everything used to build it is downloaded into build\windows, which can be deleted afterwards.
param([string]$Version = "local")
$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"

$root = Split-Path $PSScriptRoot
$work = "$root\build\windows"
$conda = "$work\env"
$tesseract = "$work\tesseract"
$env:MAMBA_ROOT_PREFIX = "$work\mamba"
New-Item -ItemType Directory -Force $work | Out-Null

# No named parameters: PowerShell would take the program's own -p as one of them.
function Invoke-Checked {
    $program = $args[0]
    $rest = @($args | Select-Object -Skip 1)
    & $program @rest
    if ($LASTEXITCODE) { throw "$program failed with exit code $LASTEXITCODE" }
}

$mamba = "$work\micromamba.exe"
if (!(Test-Path $mamba)) {
    Invoke-Checked curl.exe -fsSLo $mamba https://github.com/mamba-org/micromamba-releases/releases/latest/download/micromamba-win-64.exe
}
if (!(Test-Path "$conda\Library\bin\tesseract.exe")) {
    Invoke-Checked $mamba create -y -q -p $conda -c conda-forge python=3.13 pip tesseract
}
Invoke-Checked $mamba run -p $conda python -m pip install -q --disable-pip-version-check -r "$PSScriptRoot\requirements-contribute.txt"

# Tesseract, its libraries (including the Visual C++ runtime) and the English model, on their own.
if (Test-Path $tesseract) { Remove-Item $tesseract -Recurse -Force }
New-Item -ItemType Directory "$tesseract\tessdata" | Out-Null
Copy-Item "$conda\Library\bin\*.dll", "$conda\Library\bin\tesseract.exe", "$conda\vcruntime*.dll" $tesseract
Copy-Item "$conda\Library\bin\msvcp*.dll" $tesseract -ErrorAction SilentlyContinue
Invoke-Checked curl.exe -fsSLo "$tesseract\tessdata\eng.traineddata" https://github.com/tesseract-ocr/tessdata_fast/raw/4.1.0/eng.traineddata

Set-Content "$work\VERSION" $Version
Invoke-Checked $mamba run -p $conda pyinstaller --log-level WARN --noconfirm --onefile --name irpaint-capture `
    --paths $PSScriptRoot --specpath $work --workpath "$work\pyinstaller" --distpath "$root\dist" `
    --add-data "$PSScriptRoot\car_paths.json;." --add-data "$work\VERSION;." --add-data "$tesseract;tesseract" `
    "$PSScriptRoot\contribute.py"

# Run it as on a PC with nothing installed.
$path = $env:PATH
try {
    $env:PATH = "$env:SystemRoot\System32"
    Invoke-Checked "$root\dist\irpaint-capture.exe" --self-test
} finally {
    $env:PATH = $path
}
