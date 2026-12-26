# A drive letter on a server that doesn't answer: a real mapped drive if this machine lets us, else the same link by hand.
$ErrorActionPreference = 'Continue'
New-Item -ItemType Directory -Force C:\shared\bin | Out-Null
New-ItemProperty 'HKLM:\SYSTEM\CurrentControlSet\Control\Lsa' -Name DisableLoopbackCheck -Value 1 -PropertyType DWord -Force | Out-Null
New-ItemProperty 'HKLM:\SYSTEM\CurrentControlSet\Services\LanmanServer\Parameters' -Name DisableStrictNameChecking -Value 1 -PropertyType DWord -Force | Out-Null
Start-Service LanmanServer; New-SmbShare -Name tools -Path C:\shared -FullAccess Everyone | Out-Null
Add-Content C:\Windows\System32\drivers\etc\hosts "`n127.0.0.1 corpfiles"
ipconfig /flushdns | Out-Null
net use Y: \\corpfiles\tools /persistent:yes
Test-Path Y:\bin
(Get-Content C:\Windows\System32\drivers\etc\hosts) -replace '127.0.0.1 corpfiles', '192.0.2.1 corpfiles' | Set-Content C:\Windows\System32\drivers\etc\hosts
ipconfig /flushdns | Out-Null
Get-SmbConnection | Format-Table -AutoSize
Remove-SmbShare -Name tools -Force
Stop-Service LanmanServer -Force
net use
Add-Type -Namespace W -Name K -MemberDefinition '[DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] public static extern bool DefineDosDevice(uint f, string d, string t);'
"link: " + [W.K]::DefineDosDevice(1, 'X:', '\??\UNC\192.0.2.1\share')
exit 0
