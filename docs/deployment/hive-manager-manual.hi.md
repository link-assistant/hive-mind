# Hive Mind का मैन्युअल संचालन (भाषाएँ: [en](hive-manager-manual.md) • [zh](hive-manager-manual.zh.md) • hi • [ru](hive-manager-manual.ru.md))

`hive-manager` लॉन्चर उपलब्ध न हो तो ये कमांड सीधे चलाएँ। डिप्लॉयमेंट, Docker डेमन और प्रॉक्सी के कमांड Docker होस्ट पर चलाएँ। रिमोट होस्ट के लिए सामान्य SSH सेटिंग या `ssh -J gateway,edge-bastion deploy@hive.internal` से जुड़ें। उदाहरण Linux पर Bash का उपयोग करते हैं। नाम, पथ और इमेज डिप्लॉयमेंट प्रोफ़ाइल से लें। सापेक्ष पथ प्रोफ़ाइल की डायरेक्टरी से शुरू होते हैं।

<a name="create-and-configure-an-instance"></a>

## इंस्टेंस बनाएँ और कॉन्फ़िगर करें

यह उदाहरण `hive-mind` नाम का **नया** सामान्य इंस्टेंस बनाता है। मौजूदा स्टेट डायरेक्टरी के लिए प्रारंभिक ब्लॉक छोड़ें। डायरेक्टरी में क्रेडेंशियल हो सकते हैं, इसलिए उसे निजी रखें।

```bash
name=hive-mind
image=konard/hive-mind:latest
state="$HOME/.hive-mind"
docker pull "$image"
image_id=$(docker image inspect --format '{{.Id}}' "$image")

(
  set -e
  umask 077
  mkdir -- "$state"
  mkdir -- "$state"/{claude,codex,agents,gh,git,hive,start-command,start-logs}
  printf '{}\n' > "$state/claude.json"
  touch "$state/git/config"
  docker run --rm --pull never --network none --user root --entrypoint bash \
    --mount "type=bind,source=$state,target=/state" "$image_id" -c '
      set -e
      umask 077
      for config in claude/settings.json codex/config.toml; do
        if [ -f "/home/box/.$config" ]; then
          cp -- "/home/box/.$config" "/state/$config"
        fi
      done
      chown -R box:box /state/*
    '
)
```

सेटअप और बाद के प्रतिस्थापन के लिए यही माउंट सूची रखें। इमेज खींचना `deploy prepare` के बराबर है। उन्हीं विकल्पों से `docker create` एक बंद उम्मीदवार कंटेनर बनाता है। चालू करने से पहले उसका कमांड और माउंट जाँचें।

```bash
state_mounts=(
  --mount "type=bind,source=$state/claude,target=/home/box/.claude"
  --mount "type=bind,source=$state/claude.json,target=/home/box/.claude.json"
  --mount "type=bind,source=$state/codex,target=/home/box/.codex"
  --mount "type=bind,source=$state/agents,target=/home/box/.agents"
  --mount "type=bind,source=$state/gh,target=/home/box/.config/gh"
  --mount "type=bind,source=$state/git,target=/home/box/.config/git"
  --mount "type=bind,source=$state/hive,target=/home/box/.hive-mind"
  --mount "type=bind,source=$state/start-command,target=/home/box/.start-command"
  --mount "type=bind,source=$state/start-logs,target=/tmp/start-command/logs"
  --env GIT_CONFIG_GLOBAL=/home/box/.config/git/config
)
runtime=(--env TELEGRAM_ISOLATION=screen)
docker run -d --pull never --name "$name" --restart unless-stopped --init --user box \
  "${state_mounts[@]}" "${runtime[@]}" "$image_id" sleep infinity
```

DinD में `konard/hive-mind-dind:latest` लें और `runtime` ऐरे को `(--privileged --mount "type=volume,source=$name-dind-data,target=/var/lib/docker")` से बदलें। सामान्य इंस्टेंस को होस्ट डेमन की पहुँच देने के लिए `runtime=(--group-add "$(stat -c '%g' /var/run/docker.sock)" --mount type=bind,source=/var/run/docker.sock,target=/var/run/docker.sock)` सेट करें। DinD को होस्ट इमेज देने के लिए सॉकेट को `/var/run/host-docker.sock` पर सिर्फ़ पढ़ने योग्य बाँधें, उसका ग्रुप जोड़ें और `DIND_HOST_PASSTHROUGH_IMAGES` व `HIVE_MIND_DOCKER_ISOLATION_IMAGE_TAG` को डिप्लॉयमेंट इमेज पर सेट करें। अनुमतियाँ और स्टोरेज [Docker मार्गदर्शिका](../DOCKER.hi.md) में हैं।

<a name="sign-in-on-the-host-or-in-the-container"></a>

## होस्ट या कंटेनर में साइन इन करें

हर इंस्टेंस के क्रेडेंशियल अलग रखने के लिए कमांड उसी के अंदर चलाएँ। ब्राउज़र प्रक्रिया पूरी करते समय कमांड खुला रखें। Claude का कोड stdin पर दिया जाता है। Codex और GitHub का दिखाया कोड ब्राउज़र में डालें।

```bash
docker exec -i --user box "$name" claude auth login
docker exec -i --user box "$name" codex login --device-auth
docker exec -i --user box "$name" env GH_BROWSER=true gh-setup-git-identity --web --skip-ssh-key
```

`claude auth status`, `codex login status` और `gh auth status --hostname github.com` के साथ वही `docker exec` उपसर्ग लगाएँ। होस्ट खाते के लिए प्रोवाइडर कमांड सीधे चलाएँ। रिमोट Claude लॉगिन के लिए `ssh -T hive-production 'docker exec -i --user box hive-mind claude auth login'` stdin जोड़े रखता है। टर्मिनल चाहिए तो `docker exec -it --user box "$name" bash` खोलें या रिमोट कनेक्शन पर `ssh -t` जोड़ें। Git पहचान हेल्पर न हो तो `gh auth login --hostname github.com --git-protocol https --scopes repo,workflow,user,read:org,gist --web`, फिर `gh auth setup-git` चलाएँ और चुनी गई कमिट पहचान के लिए `git config --global user.name` व `user.email` सेट करें। दिखाया कोड [GitHub डिवाइस सक्रियण](https://github.com/login/device) पर डालें।

Codex डिवाइस कोड उपलब्ध न हो तो साधारण SSH होस्ट पर कॉलबैक फ़ॉरवर्ड करके ब्राउज़र से साइन इन करें, या स्थानीय लॉगिन के बाद कैश लक्ष्य खाते की निजी Codex डायरेक्टरी में कॉपी करें। दिखाए गए माउंट वाले कंटेनर में कैश `$state/codex` में रखें, जहाँ `box` उसे पढ़ सके। [Codex साइन-इन के विकल्प](https://learn.chatgpt.com/docs/auth?surface=cli#login-on-headless-devices)

मौजूदा नामित Claude प्रोफ़ाइल के माइग्रेशन कमांड के लिए `claude-profiles --help` देखें। GitHub SSH कुंजियाँ भी सेट करनी हों तो `gh-setup-git-identity` सीधे चलाएँ।

<a name="start-the-bot-update-or-roll-back"></a>

## बॉट चालू करें, अपडेट करें या रोलबैक करें

बॉट टोकन और सेटिंग निजी `telegram.env` में रखें। मौजूदा LINO कॉन्फ़िगरेशन के लिए `bot` ऐरे की जगह `(--mount "type=bind,source=$PWD/telegram-manager.lino,target=/home/box/telegram-manager.lino,readonly" --env HIVE_MIND_CONFIGURATION_FILE=/home/box/telegram-manager.lino)` दें। फ़ाइल `box` पढ़ सके। [Telegram कॉन्फ़िगरेशन](../CONFIGURATION.hi.md) देखें।

```bash
bot=(--env-file "$PWD/telegram.env")
docker pull "$image"
image_id=$(docker image inspect --format '{{.Id}}' "$image")
docker run --rm --pull never --network none --user box --entrypoint bash "$image_id" -ec '
  source_path=$(dirname "$(readlink -f "$(command -v hive)")")
  node "$source_path/verify-agent-runtime.mjs"
'
docker run --rm --pull never --network none --user box "${state_mounts[@]}" \
  "${bot[@]}" --entrypoint hive-telegram-bot "$image_id" --dry-run
docker create --pull never --name "$name.candidate" --restart unless-stopped --init --user box \
  "${state_mounts[@]}" "${runtime[@]}" "${bot[@]}" "$image_id" hive-telegram-bot
```

दोनों जाँचें सफल हों और दूसरा रोलआउट न चल रहा हो तभी आगे बढ़ें। `docker ps -a --format '{{.ID}} {{.Names}} {{.Status}}'` से कंटेनर ID देखें। पुराना `.previous` कंटेनर न हो तो मौजूदा इंस्टेंस रोककर `$name.previous` नाम दें। उम्मीदवार को `$name` नाम देकर चालू करें।

```bash
docker stop "$name" &&
  docker rename "$name" "$name.previous" &&
  docker rename "$name.candidate" "$name" &&
  docker start "$name"
docker inspect --format '{{.State.Status}}{{if .State.Health}} {{.State.Health.Status}}{{end}}' "$name"
docker logs --tail 60 "$name"
```

तैयारी की पुष्टि के लिए निरीक्षण दोहराएँ। बदलाव वापस लेने के लिए सक्रिय कंटेनर रोकें और खाली नाम दें, फिर `$name.previous` को सक्रिय नाम देकर चालू करें। बाधित अपडेट में बंद `.candidate` और `.previous` रह सकते हैं और सक्रिय नाम खाली हो सकता है। ऐसे में `.previous` को लौटा कर चलाएँ या रोलआउट पूरा करने के लिए सत्यापित उम्मीदवार सक्रिय करें। मैनेजर का पिछला कार्यशील कंटेनर `$name.rollback` कहलाता हो सकता है। नाम बदलने से पहले ID जाँचें। सभी प्रतिस्थापन एक ही स्टेट डायरेक्टरी लेते हैं। बंद रोलबैक कंटेनर हटाने से पहले उसका ID और उसकी आवश्यकता देखें।

| कार्रवाई                      | मूल कमांड                                                                                                                                                                                                                   |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| स्थिति और लॉग                 | `docker inspect --format '{{.State.Status}}' "$name"` और `docker logs --follow --tail 60 "$name"`                                                                                                                         |
| चालू, बंद या दोबारा चालू करें     | `docker start "$name"`, `docker stop "$name"` या `docker restart "$name"`                                                                                                                                                 |
| बंद इंस्टेंस हटाएँ और बाइंड माउंट रखें | `docker container rm "$name"`                                                                                                                                                                                             |
| इंस्टेंस उपयोगकर्ता के रूप में चलाएँ   | `docker exec -i --user box "$name" COMMAND ARG`                                                                                                                                                                           |
| डिस्क और रनटाइम जाँचें           | `df -h "$state"`, `docker version`, `docker system df -v` और `docker exec --user box "$name" hive --version`                                                                                                              |
| Docker डेमन की स्थिति या शुरुआत  | `systemctl status docker.service` या `sudo systemctl start docker.service`                                                                                                                                                |
| systemd होस्ट रीबूट करें         | `sudo systemctl reboot`                                                                                                                                                                                                   |
| Compose या Helm              | `docker compose -f compose.yaml --env-file telegram.env up -d` या `helm upgrade --install hive-mind CHART -f values.yaml`। मानों के लिए [चार्ट मार्गदर्शिका](../../README.hi.md#helm-installation-kubernetes-experimental) देखें। |

<a name="back-up-restore-and-diagnose"></a>

## बैकअप, बहाली और निदान

सभी बाइंड माउंट के स्टेट का सुसंगत बैकअप लेने से पहले इंस्टेंस रोकें। DinD वॉल्यूम और कस्टम माउंट अलग सहेजें। निजी आर्काइव स्टेट डायरेक्टरी से बाहर रखें और विश्वसनीय आर्काइव को ही नई डायरेक्टरी में बहाल करें। अलग उपयोगकर्ताओं वाले सिस्टम के बीच स्वामित्व सुरक्षित रखें।

```bash
archive="$PWD/hive-mind-$(date -u +%Y%m%dT%H%M%SZ).tar.gz"
(umask 077; set -o noclobber; tar -czf - -C "$state" . > "$archive")
tar -tzf "$archive" >/dev/null

restore="$HOME/.hive-mind-restored"
(umask 077; mkdir -- "$restore" && tar -xzf "$archive" -C "$restore")
```

होस्ट पर `docker stats --no-stream "$name"`, `docker inspect --format '{{.State.OOMKilled}} {{.State.ExitCode}} {{.State.StartedAt}} {{.State.FinishedAt}}' "$name"`, `journalctl -u docker.service --since '1 hour ago' -n 80` और `journalctl -k --since '1 hour ago' -n 80` चलाएँ। घटना के लॉग को कार्य के शुरू और समाप्त होने के समय तक सीमित करें। पुराने बूट के लिए `journalctl --list-boots` देखें और `-b` से चुनें। कंटेनर में `/sys/fs/cgroup/memory.events`, `cpu.stat`, `pids.current` और उपलब्ध प्रेशर फ़ाइलें देखें। थ्रेड और साझा मेमोरी के लिए `docker exec --user box "$name" ps -eLo pid,tid,stat,wchan:32,comm` और `docker exec --user box "$name" df -h /dev/shm` चलाएँ। चुने गए PID के लिए कंटेनर में `/proc/PID/io` और `/proc/PID/syscall` दो बार पढ़कर काउंटर मिलाएँ। iproute2 और पर्याप्त अनुमति के साथ `ss -xnp` उस प्रोसेस नेमस्पेस में जुड़े Unix स्ट्रीम सॉकेट की कतार दिखाता है।

डेमन का लाइव रिस्टोर `docker info --format '{{.LiveRestoreEnabled}}'` से जाँचें। systemd होस्ट पर root से मौजूद `/etc/docker/daemon.json` की निजी कॉपी लें। बाकी सेटिंग सुरक्षित रखते हुए उम्मीदवार कॉपी में `"live-restore": true` डालें। फ़ाइल न हो तो खाली JSON ऑब्जेक्ट लें। `dockerd --config-file CANDIDATE --validate` से जाँचें, मूल पथ पर लगाएँ और `systemctl reload docker.service` चलाएँ। `docker info --format '{{.LiveRestoreEnabled}}'` का परिणाम `true` देखें। विफलता पर बैकअप लौटाएँ या नई फ़ाइल हटाकर फिर रीलोड करें। [Docker लाइव रिस्टोर](https://docs.docker.com/engine/daemon/live-restore/)

<a name="maintenance-and-task-operations"></a>

## रखरखाव और कार्य संचालन

पैकेज के मूल प्रोग्राम होस्ट पर चलाएँ या इमेज के लिए `docker exec -i --user box "$name"` उपसर्ग लगाएँ। इंटरैक्टिव Screen अटैचमेंट के लिए `-t` जोड़ें।

| मैनेजर कमांड                                                                                                                                                        | सीधे चलाएँ                                                                                                                                                                         |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `cleanup`                                                                                                                                                        | `hive-cleanup --dry-run`                                                                                                                                                         |
| `configure-claude`                                                                                                                                               | `configure-claude --verify`                                                                                                                                                      |
| `screens`                                                                                                                                                        | `hive-screens --list`                                                                                                                                                            |
| `models`                                                                                                                                                         | `hive-models --tool codex --json`                                                                                                                                                |
| `close-linked-issues`                                                                                                                                            | `close-linked-issues --help`                                                                                                                                                     |
| `tasks list`, `status`, `attach`, `resume`, `resume-all`, `stop`, `terminate`, `pause`, `unpause`, `alias`, `rename`, `cleanup-dry-run`, `cleanup`, `upload-log` | इंस्टॉल किए गए start-command `'$'` को उचित फ़्लैग के साथ चलाएँ। उदाहरण `'$' --status UUID`, `'$' --attach UUID --read-only` और `'$' --cleanup-dry-run` हैं। आर्ग्युमेंट के लिए `'$' --help` देखें। |

`tasks backup-container` और `tasks cleanup-backed-up` के लिए पहले गैर-शून्य कोड से समाप्त कार्य चुनें। उसके Docker लेबल को `'$' --status UUID --output-format json` के एक्ज़ीक्यूशन ID और सत्र से मिलाएँ। पुराने बिना लेबल वाले कंटेनर का सटीक ID, सत्र और एग्ज़िट कोड वर्तमान रिकॉर्ड या सहेजे गए प्रयास से मिलाएँ। बाइंड माउंट और वॉल्यूम का बैकअप रूट फ़ाइल सिस्टम से अलग लें।

विफल कार्य को हटाने से पहले उसका काम सुरक्षित रखना आवश्यक है, भले ही `HIVE_MIND_KEEP_TASK_CONTAINER=never` हो। प्रबंधक निजी निर्यात पर नेटवर्क से अलग अस्थायी कंटेनर में Git चलाता है। प्रत्येक मिले हुए चेकआउट के लिए वह क्रमांकित Git बंडल बनाता है। `refs/hive-mind/backup/CONTAINER_ID` में अधूरे बदलावों के कमिट के दो मूल कमिट स्थानीय HEAD और स्टेज किए गए ट्री को सुरक्षित रखते हैं। साफ़ चेकआउट में HEAD के लिए नया कमिट नहीं बनता। प्रबंधक खाली रिपॉज़िटरी में बंडल की जाँच करता है। चेकआउट न मिलने, लिखना बाधित होने या जाँच विफल होने पर हटाने की अनुमति नहीं मिलती। पुराने निर्यात को हटाने के लिए नया सत्यापित बैकअप चाहिए। निजी निर्देशिका स्थायी वॉल्यूम पर रखें और माउंट का अलग बैकअप लें। `--reported` भी हटाने से पहले वर्तमान निर्देशिका में सत्यापित बैकअप बनाता है।

अगर होस्ट के PATH में लॉन्चर नहीं है तो तैनात कंटेनर के अंदर की CLI चलाएँ। ROOT_CONTAINER और UUID को कंटेनर के नाम और सत्र या निष्पादन के पहचानकर्ता से बदलें। ऑडिट लॉग का सीमित अंतिम भाग पढ़ता है। लॉग न मिलने या डिलीवरी की पुष्टि न होने पर परिणाम अनिश्चित रहता है।

```bash
docker exec ROOT_CONTAINER hive-manager tasks health --audit
docker exec ROOT_CONTAINER hive-manager tasks lifecycle UUID
```

ऑडिट में `receipts.recent[].launches` या `receipts.preview[].launches` से कमांड के सत्र और निष्पादन के UUID खोजें। हर रसीद में अधिकतम छह लॉन्च दिखते हैं। `rows[].history[]` से उनका मिलान करके हर चरण का समय, सफ़ाई का नतीजा और स्टार्टअप की समय सीमा बीतने से पहले `prior` में दर्ज हुई त्रुटि देखें। रीस्टार्ट के बाद `/queue` पहले के प्रयासों और दोबारा चलने की प्रतीक्षा कर रहे अनुरोधों को विफल अनुरोधों की गिनती से बाहर रखता है।

अटकी हुई जाँचों और ऑपरेशन व सत्र के अनुसार हाल की अधिकतम 32 विफलताओं के लिए `probes.pending` और `probes.failures` देखें। बीता समय निरीक्षण के समय गिना जाता है। ऑडिट प्रति प्रयास और अधिकतम आठ बॉट लॉग में से हर एक से 512 KiB तक पढ़ता है। यदि `audit.coverage.incomplete` का मान `true` है, तो बाकी लॉग सुरक्षित रखें और फिर से प्रयास करने से पहले जर्नल और चल रहे वर्कर जाँचें। केवल लॉग में कमांड दिखने से उसका चलना या सफल होना सिद्ध नहीं होता।

```bash
task=FAILED_TASK_CONTAINER
backup="$PWD/failed-task-backup"
format='{{.Id}} {{.Name}} {{.State.Status}} {{.State.ExitCode}} {{.State.StartedAt}} {{.State.FinishedAt}}'
(
  set -eo pipefail
  umask 077
  mkdir -- "$backup"
  docker inspect --format "$format" "$task" > "$backup/identity"
  read -r id container status code rest < "$backup/identity"
  [ "$status" = exited ] && [ "$code" -ne 0 ] || exit 1
  docker export "$id" | gzip -n > "$backup/filesystem.tar.gz"
  tar -tzf "$backup/filesystem.tar.gz" >/dev/null
  (cd "$backup" && sha256sum identity filesystem.tar.gz > SHA256SUMS)
)
```

यह फ़ाइल सिस्टम को फ़्लैट आर्काइव में निर्यात करता है। माउंट डेटा और कार्य लॉग अलग रखें। बंद कंटेनर की राइटेबल लेयर, एक्ज़ीक्यूशन रिकॉर्ड और लॉग की सत्यापित रसीद के लिए [विफल कार्य संरक्षण](hive-manager.hi.md#failed-task-preservation) देखें।

हटाने से पहले आर्काइव और पहचान देखें। `(cd "$backup" && sha256sum -c SHA256SUMS)` और `docker inspect --format "$format" EXACT_DOCKER_ID | diff - "$backup/identity"` चलाएँ। दोनों सफल होने पर सत्यापित बंद ID को `docker container rm EXACT_DOCKER_ID` से हटाएँ।

ये मॉड्यूल Bash लॉन्चर के बिना चल सकते हैं। चेकआउट से `source_path="$PWD/src"` सेट करें। Linux के ग्लोबल पैकेज के साथ `source_path=$(dirname "$(readlink -f "$(command -v hive)")")` सेट करें। Docker में चलाते समय पथ कंटेनर में ढूँढें। समीक्षा और लागू करने के फ़्लैग सहित [मैनेजर मार्गदर्शिका](hive-manager.hi.md#maintenance-and-diagnostics) के आर्ग्युमेंट लें। `--import` लॉन्चर वाला टर्मिनल क्रेडेंशियल फ़िल्टर लोड करता है।

```bash
node --import "$source_path/hive-manager/lib/terminal.mjs" "$source_path/hive-manager/audit-config.mjs" --help
```

| मैनेजर कमांड                                                 | `$source_path/hive-manager` में मॉड्यूल                                            |
| --------------------------------------------------------- | ------------------------------------------------------------------------------ |
| `audit-config`                                            | `audit-config.mjs`                                                             |
| `tasks report` और घटना, संग्रह तथा समूहीकरण विकल्प            | `task/report.mjs`                                                              |
| `tasks check-browser`, `check-uploads`                    | `task/check-browser.mjs`, `task/check-uploads.mjs`                             |
| `tasks recover-failed`, `recover-queue`, `repair-records` | `task/recover-failed.mjs`, `task/recover-queue.mjs`, `task/repair-records.mjs` |
| `archive-session`, `archive-sessions`, `archive-publish`  | `archive/session.mjs`, `archive/sessions.mjs`, `archive/publish.mjs`           |
| `archive-overview`                                        | `archive/overview.mjs`                                                         |
| `proxy-test`, `proxy-pcap`                                | `proxy/test.mjs`, `proxy/pcap.mjs`                                             |

<a name="telegram-mtproto-proxy"></a>

## Telegram MTProto प्रॉक्सी

डिप्लॉयमेंट वाला पोर्ट और स्टेट डायरेक्टरी लें। उदाहरण क्लासिक MTProto का है। मौजूदा प्रॉक्सी का 32-हेक्स-अंक वाला सीक्रेट रखें। शुरू करने के लिए नई स्टेट डायरेक्टरी में `(umask 077; openssl rand -hex 16 > "$proxy_state/secret")` चलाएँ या स्वीकृत सीक्रेट को `0600` अनुमति के साथ कॉपी करें।

```bash
port=443
proxy="$name-mtproxy-$port"
proxy_state="$state/mtproxy-$port"
proxy_image=mtproxy/mtproxy:latest
(umask 077; mkdir -p -- "$proxy_state")
# Initialize or import the secret before starting the proxy.
docker pull "$proxy_image"
docker run -d --name "$proxy" --restart unless-stopped --ulimit nofile=524288:524288 \
  --env WORKERS=4 --publish "$port:443" \
  --mount "type=bind,source=$proxy_state,target=/data" "$proxy_image"
```

मौजूदा प्रॉक्सी `docker start "$proxy"` से चालू करें। अपडेट के लिए इमेज खींचें, पुराना कंटेनर रोककर नाम बदलें और वही `docker run` चलाएँ। जाँच पास होने तक पुराना कंटेनर रखें। सीक्रेट रखते हुए कंटेनर रोकने और हटाने के लिए `docker stop "$proxy"` और `docker rm "$proxy"` लें। स्थिति और रीस्टार्ट नीति `docker inspect --format '{{.State.Status}} {{.HostConfig.RestartPolicy.Name}}' "$proxy"` से, पोर्ट `docker port "$proxy" 443/tcp` से और लॉग `docker logs --tail 100 "$proxy"` से देखें।

- **जाँचें या कनेक्ट करें**। Docker होस्ट पर `docker inspect --format '{{.State.Pid}} {{.NetworkSettings.SandboxKey}}' "$proxy"` से देखें कि सैंडबॉक्स और `/proc/PID/ns/net` एक ही नेमस्पेस हैं। प्रवेश की अनुमति हो तो `nsenter --net="$sandbox" -- nc -z -w 5 149.154.161.144 8888` चलाएँ और `149.154.161.184 8888` और `91.105.192.110 443` पर दोहराएँ। नेमस्पेस पहुँच न मिले तो परिणाम अनुपलब्ध मानें। क्लाइंट नेटवर्क पर `nc -z -w 5 proxy.example.org "$port"` चलाएँ, फिर अधिकृत Telegram सत्र से टेक्स्ट, दस्तावेज़ और फ़ोटो भेजकर जाँचें।
- **कैप्चर**। `(umask 077; sudo timeout --preserve-status --signal=INT --kill-after=5 15 tcpdump -p -n -i any -s 96 -c 10000 -w - tcp port "$port" > proxy.pcap)` चलाएँ। संभव हो तो `and host CLIENT_IP` से एक क्लाइंट तक सीमित करें।
- **स्नैपशॉट और तुलना**। निजी फ़ाइल में `docker inspect` से इमेज ID, स्थिति, रीस्टार्ट नीति और ulimit लिखें। वर्कर की संख्या, `docker port` का प्रकाशित पोर्ट, और `sha256sum "$proxy_state/secret"` भी लिखें। दो स्नैपशॉट `diff -u OLD NEW` से मिलाएँ। Docker से वर्कर गिनती पढ़ते समय केवल `WORKERS` कुंजी चुनें।
- **MSS सीमा**। systemd के IPv4 नियम के लिए `docker.service` से जुड़ी oneshot यूनिट लें। `ORIGINAL` और `REPLY` दोनों दिशाओं में `iptables -w -t mangle -C FORWARD -p tcp --tcp-flags SYN,RST SYN -m conntrack --ctstate DNAT --ctorigdstport "$port" --ctdir DIRECTION -j TCPMSS --set-mss 1200` से नियम देखें। न होने पर `-C` को `-I` से बदलकर लगाएँ। `RemainAfterExit=yes` सेट करें और यूनिट रुकने पर वही नियम `-D` से हटाएँ। सक्षम करने से पहले फ़ायरवॉल प्रबंधन देखें। [iptables TCPMSS](https://www.man7.org/linux/man-pages/man8/iptables-extensions.8.html)
- **निजी कनेक्शन लिंक**। `proxy.example.org` की जगह सार्वजनिक DNS नाम दें और निजी टर्मिनल में `printf 'tg://proxy?server=proxy.example.org&port=%s&secret=dd%s\n' "$port" "$(< "$proxy_state/secret")"` चलाएँ।
