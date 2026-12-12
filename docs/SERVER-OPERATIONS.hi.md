# सर्वर संचालन (languages: [en](SERVER-OPERATIONS.md) • [zh](SERVER-OPERATIONS.zh.md) • hi • [ru](SERVER-OPERATIONS.ru.md))

## सर्वर डायग्नोस्टिक्स

किसी व्यस्त `claude`, `codex`, `gemini`, `qwen`, या `opencode` PID को उसे शुरू करने
वाले hive कार्य से जोड़ने के लिए पहले built-in process diagnostic command उपयोग करें:

```bash
# agent PID, start-command session ID, GitHub task URL, workspace, match reasons और संभावित orphaned agents दिखाएँ।
hive-manager cleanup --processes

# उसी report में कोई भी PID शामिल करें।
hive-manager cleanup --pid 62220

# केवल terminal task वाले orphaned agents रोकें।
hive-manager cleanup --kill-orphaned-agents --dry-run
hive-manager cleanup --kill-orphaned-agents --force
```

`hive-manager cleanup` डिफ़ॉल्ट रूप से `--docker-isolation=succeeded` के साथ पूरे हो चुके
Docker task कंटेनर हटाता है। विफल कंटेनर, जिनमें OOM kills और रोके गए tasks शामिल हैं, साक्ष्य के
रूप में रखे जाते हैं। सारांश उनकी गिनती करता है और उन्हें हटाने वाले फ़्लैग के रूप में
`--docker-isolation=all` बताता है। Paused, चल रहे और resume के लिए रखे गए कंटेनर हर मोड में रखे
जाते हैं। यदि Docker socket पढ़ा नहीं जा सकता, तो cleanup "कोई कंटेनर नहीं" बताने के बजाय अनुमति
त्रुटि और एक संकेत प्रिंट करता है। हर रन `cleanup-<timestamp>.log` को `~/.hive-mind/logs/` में
लिखता है, या वह डायरेक्टरी लिखने योग्य न होने पर सिस्टम की अस्थायी डायरेक्टरी में।

Manual fallback: उन स्क्रीन की पहचान करें जो संसाधन खपत करने वाली प्रक्रियाओं के पैरेंट हैं।

```bash
TARGETS="62220 65988 63094 66606 1028071 4127023"

# build screen PID -> session name map
declare -A NAME
while read -r id; do spid=${id%%.*}; NAME[$spid]="$id"; done \
  < <(screen -ls | awk '/(Detached|Attached)/{print $1}')

# check each PID's environment for STY and map back to session
for p in $TARGETS; do
  sty=$(tr '\0' '\n' < /proc/$p/environ 2>/dev/null | awk -F= '$1=="STY"{print $2}')
  if [ -n "$sty" ]; then
    spid=${sty%%.*}
    echo "$p  ->  ${NAME[$spid]:-$sty}"
  else
    echo "$p  ->  (no STY; not from screen or env cleared / double-forked)"
  fi
done
```

प्रक्रिया के बारे में विवरण दिखाएँ

```bash
procinfo() {
  local pid=$1
  if [ -z "$pid" ]; then
    echo "Usage: procinfo <pid>"
    return 1
  fi
  if [ ! -d "/proc/$pid" ]; then
    echo "Process $pid not found."
    return 1
  fi

  echo "=== Process $pid ==="
  # Basic process info
  ps -p "$pid" -o user=,uid=,pid=,ppid=,c=,stime=,etime=,tty=,time=,cmd=

  echo
  # Working directory
  echo "CWD: $(readlink -f /proc/$pid/cwd 2>/dev/null)"

  # Executable path
  echo "EXE: $(readlink -f /proc/$pid/exe 2>/dev/null)"

  # Root directory of the process
  echo "ROOT: $(readlink -f /proc/$pid/root 2>/dev/null)"

  # Command line (full, raw)
  echo "CMDLINE:"
  tr '\0' ' ' < /proc/$pid/cmdline 2>/dev/null
  echo

  # Environment variables
  echo
  echo "ENVIRONMENT (key=value):"
  tr '\0' '\n' < /proc/$pid/environ 2>/dev/null | head -n 20

  # Open files (first few)
  echo
  echo "OPEN FILES:"
  ls -l /proc/$pid/fd 2>/dev/null | head -n 10

  # Child processes
  echo
  echo "CHILDREN:"
  ps --ppid "$pid" -o pid=,cmd= 2>/dev/null
}
procinfo 62220
```

## रखरखाव

### नवीनतम स्क्रीन में प्रवेश करें

```bash
s=$(screen -ls | awk '/Detached/ {print $1; exit}'); echo "Entering $s"; screen -r "$s"; echo "Left $s";
```

### सबसे पुरानी स्क्रीन में प्रवेश करें

```bash
s=$(screen -ls | awk '/Detached/ {last=$1} END{print last}'); echo "Entering $s"; screen -r "$s"; echo "Left $s";
```

### स्क्रीन प्रबंधन के लिए स्क्रिप्ट

`hive-manager screens` पूरे हो चुके solve sessions का प्रबंधन करता है। यह `@link-assistant/hive-mind` के साथ आता है, इसलिए पैकेज इंस्टॉल होने के बाद (globally, `npx` के माध्यम से, या किसी project में) यह `PATH` पर उपलब्ध रहता है।

यह detached GNU screen sessions को स्कैन करता है, ऐसे solve runs खोजता है जो पूरे हो चुके हैं और जिनका PR merge किया जा सकता है (scrollback में `process completed` और `PR is mergeable!` या `PR merged!` दोनों हों), और फिर उन्हें सूचीबद्ध करता है, उनमें प्रवेश करता है या उन्हें बंद करता है। `--list`, `--enter` और `--close` **एक ही matching शर्त** का उपयोग करते हैं, इसलिए `--list` में दिखने वाला सेट ठीक वही है जिस पर `--close` काम करेगा — पहले `--list` से जाँचें, फिर `--close` के साथ दोबारा चलाएँ।

```bash
# सुरक्षित पूर्वावलोकन — सभी पूरे हो चुके, merge योग्य solve sessions दिखाएँ।
hive-manager screens --list

# सबसे पुराना पूरा हुआ session बंद करें।
hive-manager screens --close

# सबसे नए पूरे हुए session में प्रवेश करें।
hive-manager screens --enter --newest

# सभी पूरे हुए sessions बंद करें।
hive-manager screens --close --all

# स्कैन करते समय diagnostic output दिखाएँ (matching विफल होने पर उपयोगी)।
hive-manager screens --list --verbose
```

`--list` का default `--all` है, इसलिए केवल `hive-manager screens --list` सभी matches दिखाता है। `--enter` और `--close` का default `--oldest` है क्योंकि वे स्थिति बदलते हैं। इसे बदलने के लिए `--oldest`, `--newest` या `--all` दें। पूरी option सूची के लिए `hive-manager screens --help` चलाएँ।

### सर्वर रिबूट करें।

```bash
sudo reboot
```

इससे सभी अनुपयोगी लटकती प्रक्रियाएँ और स्क्रीन हट जाएँगी, जो बदले में RAM खाली करेगी और CPU लोड कम करेगी। रिबूट से सभी अस्थायी फ़ाइलें भी साफ हो सकती हैं, इसलिए यदि रिबूट किया गया तो अगला चरण कुछ नहीं कर सकता।

### डिस्क स्पेस साफ करें।

```bash
df -h

rm -rf /tmp

df -h
```

ये कमांड `hive` उपयोगकर्ता के अंतर्गत निष्पादित किए जाने चाहिए। यदि आपने गलती से `root` उपयोगकर्ता के अंतर्गत `/tmp` फ़ोल्डर हटा दिया है, तो आपको इसे इस प्रकार पुनर्स्थापित करना होगा:

```bash
sudo mkdir -p /tmp
sudo chown root:root /tmp
sudo chmod 1777 /tmp
```

### RAM खाली करने के लिए सभी स्क्रीन बंद करें

```bash
# close all (Attached or Detached) sessions
screen -ls | awk '/(Detached|Attached)/{print $1}' \
| while read s; do screen -S "$s" -X quit; done

# remove any zombie sockets
screen -wipe

# verify
screen -ls
```

### प्रत्येक कमांड के पूर्ण तर्कों के साथ Top

```bash
top -c
```

### प्रक्रियाओं का पूरा वृक्ष देखें

```bash
ps -eo pid,ppid,user,args --forest
```

या

```bash
ps axjf
```

### किसी विशिष्ट कार्य द्वारा उत्पन्न सभी कमांड को Kill करें

```bash
pkill -f gh-issue-solver-1773073065743
```

### ms-playwright द्वारा उत्पन्न सभी headless ब्राउज़र को Kill करें

```bash
pkill -f ms-playwright/chromium_headless_shell-1200
```

यह किया जा सकता है, लेकिन अनुशंसित नहीं है क्योंकि रिबूट का बेहतर प्रभाव होता है।
