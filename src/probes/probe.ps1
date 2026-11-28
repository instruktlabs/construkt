# construkt remote probe for Windows hosts. Sent as an encoded command over ssh.
# Prints key=value lines; works in Windows PowerShell 5 and PowerShell 7.
$ErrorActionPreference = 'SilentlyContinue'
$ProgressPreference = 'SilentlyContinue'
'construkt_probe=1'
'kernel=Windows'
$os = Get-CimInstance Win32_OperatingSystem
$cpu = Get-CimInstance Win32_Processor | Select-Object -First 1
"os=$($os.Caption -replace '^Microsoft\s+', '')"
"arch=$env:PROCESSOR_ARCHITECTURE"
"hostname=$env:COMPUTERNAME"
"cpu=$($cpu.Name)"
"threads=$([Environment]::ProcessorCount)"
"mem_total_kb=$($os.TotalVisibleMemorySize)"
"mem_avail_kb=$($os.FreePhysicalMemory)"
"cpu_pct=$($cpu.LoadPercentage)"
if ($os.LastBootUpTime) { "uptime_s=$([int]((Get-Date) - $os.LastBootUpTime).TotalSeconds)" }
if (Get-Command nvidia-smi) {
  nvidia-smi --query-gpu=name,memory.total,memory.used,utilization.gpu --format=csv,noheader,nounits | ForEach-Object { "gpu=$_" }
}
Get-CimInstance Win32_LogicalDisk -Filter 'DriveType=3' | Select-Object -First 6 | ForEach-Object {
  "disk=$($_.DeviceID)|$([int64]($_.Size / 1KB))|$([int64](($_.Size - $_.FreeSpace) / 1KB))|$([int64]($_.FreeSpace / 1KB))"
}
'construkt_probe_end=1'
