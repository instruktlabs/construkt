# construkt remote probe for POSIX hosts (Linux, macOS, Android/Termux).
# Fed to `sh` over ssh on stdin. Prints key=value lines; a value that cannot be
# read is printed empty and construkt leaves that field out.
echo construkt_probe=1
k=$(uname -s 2>/dev/null)
echo "kernel=$k"
echo "arch=$(uname -m 2>/dev/null)"
echo "hostname=$(hostname 2>/dev/null || uname -n 2>/dev/null)"
if [ "$k" = Darwin ]; then
  echo "os=macOS $(sw_vers -productVersion 2>/dev/null)"
  echo "cpu=$(sysctl -n machdep.cpu.brand_string 2>/dev/null)"
  echo "threads=$(sysctl -n hw.logicalcpu 2>/dev/null)"
  m=$(sysctl -n hw.memsize 2>/dev/null)
  [ -n "$m" ] && echo "mem_total_kb=$((m / 1024))"
  echo "load1=$(sysctl -n vm.loadavg 2>/dev/null | awk '{print $2}')"
else
  if [ -r /etc/os-release ]; then
    echo "os=$(. /etc/os-release 2>/dev/null; echo "${NAME} ${VERSION_ID}")"
  elif command -v getprop >/dev/null 2>&1; then
    echo "os=Android $(getprop ro.build.version.release 2>/dev/null)"
  else
    echo "os=$k $(uname -r 2>/dev/null)"
  fi
  c=$(awk -F': *' '/^model name/{print $2; exit}' /proc/cpuinfo 2>/dev/null)
  [ -z "$c" ] && c=$(awk -F': *' '/^(Hardware|Model)/{print $2; exit}' /proc/cpuinfo 2>/dev/null)
  [ -z "$c" ] && command -v getprop >/dev/null 2>&1 && c=$(getprop ro.soc.model 2>/dev/null)
  echo "cpu=$c"
  echo "threads=$(getconf _NPROCESSORS_ONLN 2>/dev/null || nproc 2>/dev/null)"
  awk '/^MemTotal:/{print "mem_total_kb="$2} /^MemAvailable:/{print "mem_avail_kb="$2}' /proc/meminfo 2>/dev/null
  echo "load1=$(cut -d' ' -f1 /proc/loadavg 2>/dev/null)"
  echo "uptime_s=$(cut -d. -f1 /proc/uptime 2>/dev/null)"
fi
if command -v nvidia-smi >/dev/null 2>&1; then
  nvidia-smi --query-gpu=name,memory.total,memory.used,utilization.gpu --format=csv,noheader,nounits 2>/dev/null | sed 's/^/gpu=/'
fi
# Real filesystems, one line per device: mount|total|used|available, in KiB.
df -Pk 2>/dev/null | awk 'NR > 1 { m=$6; for (i=7; i<=NF; i++) m=m " " $i; if (($1 ~ /^\// || m == "/") && !seen[$1]++ && m !~ /^\/(boot|snap|run|dev|sys|proc|etc|System|private|var\/lib\/docker)(\/|$)/) print "disk=" m "|" $2 "|" $3 "|" $4 }' | head -n 6
echo construkt_probe_end=1
