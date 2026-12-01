# Reproducible synthetic speech only. No recording or network access.
# Run before benchmark-transcription.js --live; requires the French Windows voice.
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Speech
$fixtureRoot = Split-Path $PSScriptRoot -Parent
$fixtureSource = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'transcription-fixtures.json') -Raw -Encoding UTF8 | ConvertFrom-Json
$shortDir = Join-Path $fixtureRoot '_audit-transcription'
$longDir = Join-Path $fixtureRoot '_audit-mic'
New-Item -ItemType Directory -Force -Path $shortDir, $longDir | Out-Null

function New-SpeechFixture([string]$path, [int]$count) {
  $synth = New-Object System.Speech.Synthesis.SpeechSynthesizer
  try {
    $synth.SelectVoice($fixtureSource.voice)
    $synth.Rate = 0
    $format = New-Object System.Speech.AudioFormat.SpeechAudioFormatInfo(48000, [System.Speech.AudioFormat.AudioBitsPerSample]::Sixteen, [System.Speech.AudioFormat.AudioChannel]::Mono)
    $synth.SetOutputToWaveFile($path, $format)
    if ($count -eq 0) {
      $synth.Speak($fixtureSource.short)
    } else {
      $builder = New-Object System.Speech.Synthesis.PromptBuilder
      $builder.StartVoice($fixtureSource.voice)
      $builder.AppendBreak([TimeSpan]::FromMilliseconds(900))
      for ($index = 0; $index -lt $count; $index++) {
        $builder.AppendText('Phrase num' + [char]0xE9 + 'ro ' + $fixtureSource.numbers[$index] + ' : ' + $fixtureSource.clauses[$index] + '.')
        $builder.AppendBreak([TimeSpan]::FromMilliseconds(1400))
      }
      $builder.AppendBreak([TimeSpan]::FromMilliseconds(600))
      $builder.EndVoice()
      $synth.Speak($builder)
    }
  } finally { $synth.Dispose() }
  Write-Output ('Generated synthetic fixture: ' + $path)
}

New-SpeechFixture (Join-Path $shortDir 'short_fr.wav') 0
New-SpeechFixture (Join-Path $longDir 'long45.wav') 8
New-SpeechFixture (Join-Path $longDir 'long155.wav') 26

