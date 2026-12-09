param([int] $PageNumber = 1)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$null = [Windows.Data.Pdf.PdfDocument,Windows.Data.Pdf,ContentType=WindowsRuntime]
$null = [Windows.Data.Pdf.PdfPageRenderOptions,Windows.Data.Pdf,ContentType=WindowsRuntime]
$null = [Windows.Storage.Streams.InMemoryRandomAccessStream,Windows.Storage.Streams,ContentType=WindowsRuntime]
$methods = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 }
$typed = $methods | Where-Object { $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1' } | Select-Object -First 1
$action = $methods | Where-Object { $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncAction' } | Select-Object -First 1
$inputBytes = [IO.MemoryStream]::new()
[Console]::OpenStandardInput().CopyTo($inputBytes)
$inputBytes.Position = 0
$source = [IO.WindowsRuntimeStreamExtensions]::AsRandomAccessStream($inputBytes)
$load = $typed.MakeGenericMethod([Windows.Data.Pdf.PdfDocument]).Invoke($null,@([Windows.Data.Pdf.PdfDocument]::LoadFromStreamAsync($source)))
$load.Wait()
$document = $load.Result
if ($PageNumber -lt 1 -or $PageNumber -gt $document.PageCount) { throw 'Page outside document' }
$page = $document.GetPage($PageNumber - 1)
$dest = [Windows.Storage.Streams.InMemoryRandomAccessStream]::new()
try {
  $options = [Windows.Data.Pdf.PdfPageRenderOptions]::new()
  $size = $page.Size
  $options.DestinationWidth = [Math]::Max(1,[Math]::Min(1100,[Math]::Round(1500 * $size.Width / [Math]::Max(1,$size.Height))))
  $options.BitmapEncoderId = [Guid]'27949969-876a-41d7-9447-568f6a35a4dc'
  $render = $action.Invoke($null,@($page.RenderToStreamAsync($dest,$options)))
  $render.Wait()
  $dest.Seek(0)
  $bytes = [IO.MemoryStream]::new()
  [IO.WindowsRuntimeStreamExtensions]::AsStreamForRead($dest).CopyTo($bytes)
  [pscustomobject]@{pages=[int]$document.PageCount;image=[Convert]::ToBase64String($bytes.ToArray())} | ConvertTo-Json -Compress
} finally { $page.Dispose(); $dest.Dispose(); $inputBytes.Dispose() }
