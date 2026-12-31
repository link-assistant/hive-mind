# Hive Mind मैनेजर (भाषाएँ: [en](hive-manager.md) • [zh](hive-manager.zh.md) • hi • [ru](hive-manager.ru.md))

[Control Center माइग्रेशन गाइड](control-center/README.md)

`hive-manager` स्थानीय डिप्लॉयमेंट होस्ट पर, डेवलपर मशीन से SSH के ज़रिए और Hive Mind इमेज के भीतर चलता है। यह `@link-assistant/hive-mind` के साथ आता है। पैकेज इंस्टॉल किए बिना एक कॉपी चाहिए तो स्क्रिप्ट डाउनलोड करें या Bash में स्ट्रीम करें।

```bash
npm install -g @link-assistant/hive-mind
hive-manager --help

curl -fsSL https://raw.githubusercontent.com/link-assistant/hive-mind/main/src/hive-manager/cli.sh | bash
curl -fsSL https://raw.githubusercontent.com/link-assistant/hive-mind/main/src/hive-manager/cli.sh | bash -s -- deploy --help
```

इंटरैक्टिव कमांड, रीडायरेक्ट और दोबारा इस्तेमाल के लिए फ़ाइल सहेजकर Bash से चलाएँ। डाउनलोड पिन करने के लिए `main` को रिलीज़ रेफ़रेंस या कमिट SHA से बदलें। डिप्लॉयमेंट की तैयारी और बुनियादी `deploy backup` के लिए Bash और सामान्य Linux टूल काफ़ी हैं। Docker संचालन के लिए होस्ट पर Docker Engine और उसकी अनुमति चाहिए। पैकेज वाले रखरखाव के लिए Node.js और Hive Mind या npm चाहिए। [CLI, होस्ट पैकेज और इमेज पिन करें](#pinning-the-cli-host-package-and-image)

<a name="javascript-library"></a>

## JavaScript लाइब्रेरी

प्रोजेक्ट में `@link-assistant/hive-mind` इंस्टॉल करें और Node.js 24.15.0 या बाद के संस्करण से सार्वजनिक `@link-assistant/hive-mind/hive-manager` एंट्री पॉइंट इंपोर्ट करें। पैकेज में TypeScript घोषणाएँ हैं। इंपोर्ट से कमांड, फ़ाइल लेखन या आउटपुट नहीं होता।

```js
import { HiveManagerError, previewTaskRecordRepair } from '@link-assistant/hive-mind/hive-manager';

try {
  const preview = await previewTaskRecordRepair({
    uuids: ['40950000-1111-4000-8000-000000000001'],
  });
  console.log(preview.outcomes);
} catch (error) {
  if (!(error instanceof HiveManagerError)) throw error;
  console.error(error.code, error.message);
}
```

| फ़ंक्शन                                            | डेटा और नतीजा                                                                                                                                                       | समकक्ष CLI                        |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------- |
| `inspectTasks(tasks, { limit })`                | start-command रिकॉर्ड में स्थिति के अनुसार कार्य और हाल की विफलताएँ गिनता है।                                                                                               | `tasks report [--limit NUMBER]`  |
| `groupTaskFailures(tasks, { limit })`           | विफल प्रयास बैकएंड, प्रकार और एग्ज़िट कोड से समूहित होते हैं। दोनों रिपोर्ट फ़ंक्शन में डिफ़ॉल्ट 25 और सीमा 1 से 1,000 है।                                                               | `tasks report --group`           |
| `inspectTaskWindow(tasks, { uuid, attempt })`   | `startedAt` और `finishedAt` UTC में मिलते हैं। जारी प्रयास का समाप्ति समय `null` है।                                                                                       | `tasks report --window UUID`     |
| `collectTaskEvidence(tasks, { uuid, attempt })` | प्रयास का सीमित लॉग सारांश देता है। दोनों चयन फ़ंक्शन में `attempt` छोड़ने पर नवीनतम प्रयास चुना जाता है।                                                                         | `tasks report --collect UUID`    |
| `previewTaskRecordRepair({ uuids, appFolder })` | start-command स्टोर और चलते Docker स्नैपशॉट पढ़ता है। हर मेल खाते UUID के लिए कंटेनर नाम सहित `eligible` या `ambiguous` देता है। योग्य स्नैपशॉट न हो तो उस UUID का परिणाम नहीं आता। | `tasks repair-records [UUID...]` |

निरीक्षण फ़ंक्शन को start-command की JSON सूची या स्नैपशॉट से `executions` ऐरे दें। `collectTaskEvidence` रिकॉर्ड का `logPath` पढ़ता है। कार्य होस्ट के भरोसेमंद रिकॉर्ड दें। मरम्मत प्रीव्यू को start-command 0.44.0–0.48.0, 1.0.0–1.0.4, 1.1.0–1.1.2, 1.2.1 या 1.2.2 का प्रोग्राम (`$`) और `PATH` पर Docker चाहिए। `appFolder` का डिफ़ॉल्ट `START_APP_FOLDER` या `~/.start-command` है। `uuids` खाली हो या न मिले तो सभी रिकॉर्ड देखे जाते हैं।

`HiveManagerError.code` से अमान्य चयन (`INVALID_INPUT`, `TASK_NOT_FOUND`, `ATTEMPT_NOT_FOUND`, `TASK_WINDOW_UNAVAILABLE`), मरम्मत की निर्भरता और पढ़ने की त्रुटियाँ (`START_COMMAND_UNAVAILABLE`, `TASK_RECORDS_UNAVAILABLE`, `DOCKER_INSPECTION_FAILED`) सँभालें। अस्पष्ट मिलान प्रीव्यू में दिखता है। केवल `tasks repair-records --apply` पात्रता दोबारा जाँचकर स्नैपशॉट अपनाता है और वॉचर जोड़ता है। प्रोफ़ाइल, शेड्यूल, घटना मार्ग और सीक्रेट ऑपरेटर तय करते हैं। डिप्लॉय, अपनाने और प्रकाशन की मंज़ूरी के लिए मौजूदा CLI फ़्लैग हैं।

<a name="first-deployment"></a>

## पहला डिप्लॉयमेंट

स्थायी स्टेट तैयार करके सेटअप कंटेनर चालू करें। हर साइन-इन अलग चलाएँ ताकि उसे टर्मिनल मिले।

```bash
hive-manager deploy --setup apply
hive-manager deploy auth github
hive-manager deploy auth claude
hive-manager deploy auth codex
```

केवल सेटअप के लिए Docker होस्ट पर `curl -fsSL https://raw.githubusercontent.com/link-assistant/hive-mind/main/src/hive-manager/cli.sh | bash -s -- deploy --setup apply` चलाएँ। साइन-इन से पहले npm या Bun से इंस्टॉल करें या Bash स्क्रिप्ट सहेजें ताकि कमांड stdin से जवाब पढ़ सके।

Telegram के लिए `TELEGRAM_BOT_TOKEN` और उचित अनुमति-सूची व सेटिंग वाली निजी env फ़ाइल बनाएँ या `--bot-config` से मौजूदा निजी LINO कॉन्फ़िगरेशन लें। Docker env फ़ाइल में सीधे `KEY=value` पंक्तियाँ दें। LINO प्रारूप [Telegram बॉट सेटिंग](../CONFIGURATION.hi.md) में है। बाइंड माउंट की गई फ़ाइल इमेज के `box` के लिए पठनीय और होस्ट पर निजी हो।

```bash
hive-manager deploy --env-file ./telegram.env --dry-run apply
hive-manager deploy --env-file ./telegram.env apply
hive-manager deploy logs --follow --tail 60
```

डिफ़ॉल्ट रूप से Telegram कतार संभालता है। स्थानीय सहायक कंटेनर के लिए `--use-orchestrator` या API को मुख्य प्रक्रिया बनाने के लिए `HIVE_MIND_MASTER=orchestrator` चुनें। [कार्य प्रबंधन](../ORCHESTRATOR.hi.md) देखें।

Telegram के साथ निगरानी में X क्लाइंट चलाने के लिए [प्रायोगिक X बॉट](../X-BOT.hi.md) देखें।

Docker डेमन वाले इंस्टेंस के लिए `--variant dind` चुनें। इसमें प्रिविलेज्ड कंटेनर और अंदर के Docker स्टेट के लिए अलग `<name>-dind-data` वॉल्यूम है। सामान्य डिप्लॉयमेंट में Screen आइसोलेशन डिफ़ॉल्ट है। होस्ट डेमन के लिए `--docker-socket /var/run/docker.sock` चुनें। सॉकेट से इंस्टेंस को होस्ट डेमन पर नियंत्रण मिलता है। DinD अपना अंदरूनी डेमन रखते हुए इससे होस्ट इमेज ले सकता है। [Docker डिप्लॉयमेंट विकल्प](../DOCKER.hi.md)

मैनेजर Git पहचान को डिप्लॉयमेंट स्टेट की `git/config` में रखता है। पुराने मैन्युअल होस्ट-सॉकेट डिप्लॉयमेंट की `gitconfig` फ़ाइल उसी स्टेट में हो तो `git` शुरू करते समय उससे `git/config` बनता है। बाद के डिप्लॉयमेंट मैनेज किया कॉन्फ़िगरेशन रखते हैं।

टैग, डाइजेस्ट या संगत कस्टम इमेज चुनने के लिए `--image IMAGE` चलाएँ। `--no-pull` पहले से मौजूद इमेज लेता है। Telegram बॉट की जगह अन्य सेवा के लिए `apply -- COMMAND ARG...` में स्टार्ट कमांड दें। जारी डिप्लॉयमेंट रोके बिना इमेज तैयार करने के लिए `deploy prepare` लें।

DinD और होस्ट-सॉकेट इंस्टेंस Docker आइसोलेशन कार्यों के लिए टास्क इमेज लेते हैं। मैनेजर पूरा रेफ़रेंस `HIVE_MIND_DOCKER_ISOLATION_IMAGE` में भेजता है। डिफ़ॉल्ट डिप्लॉयमेंट इमेज साझा होती है, इसलिए DinD इमेज एक बार रखी जाती है। `latest` जैसे बदलने वाले टैग पर मैनेजर इमेज में बना रिलीज़ टैग, जैसे `konard/hive-mind-dind:2.49.0`, तभी पिन करता है जब वह उसी इमेज का हो। टैग न हो तो `deploy prepare` और `apply` उसे खींचते हैं। अन्य इमेज के लिए `--task-image IMAGE`, प्रोफ़ाइल कुंजी `task-image=`, या env फ़ाइल में `HIVE_MIND_DOCKER_ISOLATION_IMAGE` दें। env फ़ाइल का `HIVE_MIND_DOCKER_ISOLATION_IMAGE_TAG` टैग होना चाहिए, जैसे `2.49.0`, जो डिप्लॉयमेंट इमेज की रिपॉज़िटरी से जुड़ता है। होस्ट सॉकेट वाला DinD केवल टास्क इमेज पास करता है। `io.github.link-assistant.hive-manager.task-image` लेबल चुनी इमेज दिखाता है। `deploy prepare`, `apply` और `update` स्पष्ट रेफ़रेंस को स्थानीय टैग होने पर भी खींचते हैं। स्थानीय डिप्लॉयमेंट में `--no-pull` के साथ `apply` या `update` लें।

<a name="migrate-persistent-bot-state"></a>

### बॉट का स्थायी डेटा स्थानांतरित करें

होस्ट के `<state-dir>/hive` को रूट कंटेनर में `/home/box/.hive-mind` पर लिखने की अनुमति के साथ बाइंड करें। सिर्फ़ प्रमाणीकरण की डायरेक्टरी माउंट करने पर डेटा कंटेनर की अपनी परत में रह सकता है। कंटेनर बदलने पर यह डेटा खो जाएगा और होस्ट का Docker डेमन `state/solve-locks` को टास्क कंटेनर में माउंट नहीं कर पाएगा। `apply` और `update` स्विच करने से पहले नए कंटेनर की जाँच करते हैं। मौजूदा इंस्टेंस के लिए उसी नाम और स्टेट डायरेक्टरी के साथ `deploy doctor` चलाएँ।

1. कतार खाली होने और टास्क पूरे होने के बाद बॉट रोकें। रुके हुए कंटेनर को सुरक्षित रखें और होस्ट की पूरी स्टेट डायरेक्टरी का निजी बैकअप लें। इसमें कंटेनर की अपनी परत की फ़ाइलें शामिल नहीं होतीं।
2. सही स्रोत चुनें। `host` स्टेट डायरेक्टरी में मौजूद पुराने `state/`, `logs/` और `merged-pr-sweeper.json` की कॉपी बनाता है। `container` रुके हुए कंटेनर की पूरी `/home/box/.hive-mind` डायरेक्टरी कॉपी करता है। दोनों में डेटा हो तो दोनों का बैकअप लेकर ऑफ़लाइन मिलान करें। कमांड मूल फ़ाइलें सुरक्षित रखता है और पहले से मौजूद `hive` को खाली होने पर भी नहीं बदलता। बैकअप लेकर उसे अलग रखें। सही डेटा पहले से `hive` में हो तो माइग्रेशन छोड़ दें।
3. सामान्य डिप्लॉयमेंट प्रोफ़ाइल और इमेज इस्तेमाल करें। नीचे तैयार की गई स्थानीय इमेज फ़ाइलों का मालिक सेट करती है। SSH के लिए हर `deploy` से पहले `--host HOST` जोड़ें और लक्ष्य होस्ट के पथ इस्तेमाल करें।

```bash
hive-manager deploy --profile ./instance prepare
hive-manager deploy --profile ./instance stop
# बैकअप के बाद केवल एक माइग्रेशन कमांड चलाएँ।
hive-manager deploy --profile ./instance migrate-state host
# hive-manager deploy --profile ./instance migrate-state container
hive-manager deploy --profile ./instance apply
hive-manager deploy --profile ./instance doctor
```

Control Center के लिए कॉपी करने के बाद [cc8679b](https://github.com/link-assistant/hive-mind-control-center/commit/cc8679b) या नए संस्करण की सामान्य स्थानीय या रिमोट डिप्लॉयमेंट स्क्रिप्ट चलाएँ। वही इंस्टेंस नाम और स्टेट डायरेक्टरी रखें। रीस्टार्ट से माउंट नहीं बदलते। जाँच विफल हो तो बैकअप रखें और मूल कंटेनर बहाल करें।

डिप्लॉयमेंट होस्ट पर अपना इंस्टेंस नाम और इंस्टॉल की गई टास्क इमेज डालकर अंतिम कंटेनर की जाँच करें और DooD रिज़ॉल्वर चलाएँ। पहले `bind true` और होस्ट का वास्तविक पथ दिखना चाहिए। फिर स्रोत के अंत में `/hive/state/solve-locks` और लक्ष्य में `/home/box/.solve-locks` दिखना चाहिए। कतार फिर खोलने से पहले बॉट की स्थिति जाँचें।

```bash
docker inspect --format '{{range .Mounts}}{{if eq .Destination "/home/box/.hive-mind"}}{{println .Type .RW .Source}}{{end}}{{end}}' hive-mind
docker exec -i --user box hive-mind bash -c 'cd "$(dirname "$(readlink -f "$(command -v hive)")")" && node --input-type=module' <<'JS'
import { mkdir } from 'node:fs/promises';
import { resolveDockerIsolationMountSources } from './lib/docker/mount-namespace.mjs';
const source = '/home/box/.hive-mind/state/solve-locks';
await mkdir(source, { recursive: true, mode: 0o700 });
console.log(await resolveDockerIsolationMountSources({
  mounts: [{ source, target: '/home/box/.solve-locks' }],
  image: 'konard/hive-mind:latest',
}));
JS
```

<a name="profiles-and-remote-use"></a>

## प्रोफ़ाइल और रिमोट उपयोग

लक्ष्य पर हर डिप्लॉयमेंट की अलग प्रोफ़ाइल रखें। मान शाब्दिक और सापेक्ष पथ प्रोफ़ाइल की डायरेक्टरी से हैं। CLI ओवरराइड `--profile` के बाद दें। लक्ष्य पर डिफ़ॉल्ट कंटेनर `hive-mind` और स्टेट `~/.hive-mind` हैं। कई इंस्टेंस के लिए नाम और पथ अलग रखें।

```ini
name=hive-production
variant=dind
state-dir=./state
env-file=./telegram.env
```

कुंजियों, होस्ट सत्यापन, DNS और रूटिंग के लिए सामान्य OpenSSH सेटिंग लें। मैनेजर स्क्रिप्ट और फ़्लैग होस्ट को भेजता है। सामान्य `deploy backup` जैसे Bash ऑपरेशन लक्ष्य पर Hive Mind के बिना चल सकते हैं। प्रोफ़ाइल, स्टेट, क्रेडेंशियल और Docker लक्ष्य पर हैं। SSH विकल्प कमांड से पहले दें।

```bash
hive-manager --host hive-production deploy --profile ./hive/production.conf update
hive-manager --host deploy@hive.internal --jump gateway,edge-bastion deploy status
hive-manager --host hive-production --tty deploy --tty exec -- bash
```

लक्ष्य एलियस में `ProxyJump` सेट करें, SSH ट्रांसपोर्ट प्रॉक्सी के लिए `ProxyCommand` रखें या जुड़े VPN का उपयोग करें। कमांड लाइन के OpenSSH विकल्प `--ssh-config`, `--ssh-port` और दोहराए जाने वाले `--ssh-option` हैं। इंटरैक्टिव Docker exec में `deploy` के दोनों ओर `--tty` दें। पाइप और फ़ाइल ट्रांसफ़र में दोनों छोड़ें। [OpenSSH क्लाइंट](https://man.openbsd.org/ssh_config)

<a name="pinning-the-cli-host-package-and-image"></a>

### CLI, होस्ट पैकेज और इमेज पिन करें

ऑपरेटर CLI को सटीक npm रिलीज़ से इंस्टॉल करें या उसकी Git टैग स्क्रिप्ट सहेजें। हर SSH कॉल का Bash प्रोग्राम ऑपरेटर CLI देता है। होस्ट रखरखाव के लिए `HIVE_MANAGER_PACKAGE_VERSION` में `2.48.0` जैसा सटीक संस्करण रखें। मान SSH कमांड में जाता है, इसलिए OpenSSH env फ़ॉरवर्डिंग नहीं चाहिए। इंस्टॉल किया `@link-assistant/hive-mind` तभी चलता है जब मैनिफ़ेस्ट पिन से मिले और मॉड्यूल मौजूद हो। अन्यथा Node रखरखाव npm से सटीक संस्करण लेकर जाँचता है। होस्ट के Python कार्यों में `deploy global-tools`, `deploy tool-services`, समीक्षित बैकअप और बंडल बहाली के लिए मेल खाता इंस्टॉल चाहिए। बिना पिन पहले इंस्टॉल चुनता है, फिर npm का `latest` टैग। npm डिस्ट टैग बदल सकते हैं।

दोनों मशीनों पर रिलीज़ इंस्टॉल करके दोनों इंस्टॉलेशन और होस्ट डिस्पैच जाँचें। `HIVE_MANAGER_PACKAGE_DIAGNOSTICS=1` पैकेज नाम, संस्करण और इंस्टॉल या npm स्रोत stderr में देता है। यह पिन के साथ SSH पर जाता है और कमांड का stdout स्क्रिप्ट के लिए उपलब्ध रहता है।

```bash
release=2.48.0 # Example host package version
hive-manager --version
ssh hive-production hive-manager --version
HIVE_MANAGER_PACKAGE_VERSION="$release" HIVE_MANAGER_PACKAGE_DIAGNOSTICS=1 \
  hive-manager --host hive-production deploy disk --help
```

इमेज स्वतंत्र रूप से प्रोफ़ाइल में `image=` या `--image` से चुनें। रिलीज़ टैग या डाइजेस्ट लें। प्रकाशित इमेज में मैनेजर रैपर और मेल खाता Hive Mind पैकेज है। कंटेनर के भीतर `deploy tasks report` जैसे कमांड वहीं के टूल लेते हैं। होस्ट पिन होस्ट रखरखाव पर लागू है। डिप्लॉय पैकेज `hive-manager --host hive-production deploy exec -- hive-manager --version` से अलग देखें।

<a name="verifying-manually-installed-claude-code-and-stock-codex"></a>

### मैन्युअल Claude Code और स्टॉक Codex जाँचें

रनटाइम सत्यापक मान्य Claude
Code संस्करण लेबल स्वीकार करता है। मानक इमेज अपस्ट्रीम Codex चलाती हैं और
उपलब्ध होने पर GPT-6.3 Astra या उससे नया Astra चुनती हैं। स्पष्ट नेटिव स्टोरेज पथ
समीक्षित नेटिव एडेप्टर चुनते हैं। मैन्युअल इंस्टॉल में
वर्तमान स्थिर `@openai/codex` पैकेज लें और `HIVE_MIND_ALLOW_STOCK_CODEX=1`
सत्यापक और संबंधित Hive Mind प्रोसेस के परिवेश में सेट करें।

```bash
HIVE_MIND_ALLOW_STOCK_CODEX=1 node src/verify-agent-runtime.mjs
```

Hive Mind चेकआउट या पैकेज की डायरेक्टरी से चलाएँ। Codex
स्टॉक पैकेज मैनेजर की एंट्री तक पहुँचे। मानक
Codex स्टोरेज के साथ स्टॉक मोड रखें। ऑडिट सत्यापित
पैकेज ट्री या चुने स्टॉक पैकेज से बना ट्री मानता है। पुराने
इंस्टॉल में असंगत ट्री हो तो Codex प्रोसेस रोककर
`skills/.system` प्रभावित Codex होम से हटाकर दूसरी जगह रखें ताकि Codex उसे बना सके।
`auth.json` और बाकी Codex होम वहीं रखें।

सत्यापन की विफल अवस्था देखने के लिए `HIVE_MIND_AGENT_RUNTIME_DEBUG=1` सेट करें।

<a name="headless-sign-in"></a>

## हेडलेस साइन-इन

चुने होस्ट के वर्तमान खाते के लिए `auth` और कंटेनर के `box` खाते के लिए `deploy auth` लें। चयनित परिवेश के Claude, Codex, GitHub या Antigravity CLI इस्तेमाल होते हैं। GitHub को `gh-setup-git-identity` भी चाहिए। Hive Mind इमेज में ये टूल हैं। मैनेज किए डिप्लॉयमेंट में अपडेट वाली प्रोफ़ाइल या नाम लें ताकि क्रेडेंशियल स्टेट माउंट में रहें। Antigravity टर्मिनल में इंटरैक्टिव मेनू खोलता है। बाकी साइन-इन कमांड सामान्य stdin/stdout और जंप होस्ट समेत SSH पर चलते हैं।

```bash
hive-manager --host hive-production deploy --profile ./hive/production.conf auth claude
hive-manager --host hive-production deploy --profile ./hive/production.conf auth codex
hive-manager --host hive-production deploy --profile ./hive/production.conf auth github
hive-manager --host hive-production deploy --profile ./hive/production.conf auth claude status
hive-manager --host hive-production --tty deploy --tty --profile ./hive/production.conf auth antigravity
```

- **Claude**। ब्राउज़र में अनुमति का URL खोलें, कोड चल रहे कमांड में पेस्ट करें और कहने पर Enter दबाएँ।
- **Codex**। ChatGPT सुरक्षा या वर्कस्पेस अनुमतियों में डिवाइस कोड चालू करें। लिंक खोलें और कोड ब्राउज़र में डालें। कमांड अनुमति का इंतज़ार करता है। [Codex प्रमाणीकरण](https://learn.chatgpt.com/docs/auth?surface=cli#login-on-headless-devices)
- **GitHub**। [GitHub डिवाइस सक्रियण](https://github.com/login/device) पर एक बार वाला कोड दें। कमांड लक्ष्य परिवेश में Git पहचान और HTTPS क्रेडेंशियल भी सेट करता है।
- **Antigravity**। `agy` मेनू में साइन-इन का तरीका चुनें। `auth antigravity status` Google खाते का कोटा जाँचता है। Linux पर खाते में साइन-इन के लिए `agy` चलाने वाले परिवेश में Secret Service कीरिंग और D-Bus चाहिए। मैनेज किए डिप्लॉयमेंट में सेटिंग और बातचीत का डेटा स्टेट डायरेक्टरी के `antigravity` फ़ोल्डर में रहता है। समीक्षा किए गए बैकअप में इसे शामिल करने के लिए `--provider antigravity` दें। अलग Docker वर्कर के लिए डिप्लॉयमेंट परिवेश में `GEMINI_API_KEY` सेट करें ताकि टास्क लॉन्चर उसे कंटेनर में भेज सके। [Antigravity प्रमाणीकरण](https://antigravity.google/docs/install/?tab=cli)

चुने परिवेश की जाँच के लिए साइन-इन कमांड में `status` जोड़ें। एक बार के कोड निजी टर्मिनल में रखें। सीधे प्रोवाइडर कमांड और मैनेजर के बिना डिप्लॉयमेंट के लिए [मैन्युअल संचालन](hive-manager-manual.hi.md) देखें।

<a name="updates-and-recovery"></a>

## अपडेट और रिकवरी

```bash
hive-manager deploy --profile ./production.conf doctor
hive-manager deploy --profile ./production.conf prepare
hive-manager deploy --profile ./production.conf update
hive-manager deploy --profile ./production.conf rollback
```

हर अपडेट में वही प्रोफ़ाइल रखें। मैनेजर पुराने कंटेनर को रोकने से पहले इमेज खींचकर जाँचता है और Telegram कॉन्फ़िगरेशन देखता है। स्टार्ट विफल हो तो पुराना लौटाता है और सफलता पर एक बंद रोलबैक कंटेनर रखता है। तैयार होने की पुष्टि इमेज के हेल्थ चेक या लगातार जाँचों में कंटेनर चलता देखकर होती है। सेवा की समस्या के लिए चालू बॉट के लॉग देखें। रोलबैक कंटेनर बदलता है और उस समय का साझा स्टेट रखता है। बाधित रोलआउट के बाद `deploy recover` चलाएँ। यह `.candidate` और `.previous` पर छूटे कंटेनर सँभालता है।

`apply` और `update` चलते काम वाले इंस्टेंस को रोकने से बचते हैं। इमेज खींचने से पहले और रोकने से ठीक पहले मैनेजर `box` बनकर `$ --list --running` से जारी या रुके start-command एक्ज़ीक्यूशन देखता है। कंटेनर के `/proc` से बिना आइसोलेशन के `solve`, `hive`, `task`, `fix`, `review` भी देखता है। काम मिले तो उसे दिखाकर कोड 75 से रुकता है। जाँच न हो तो कोड 1 है। `--wait SECONDS` दिए समय तक इंतज़ार करता है। `--force` काम रोककर भी बदलता है और रोका गया काम दिखाता है। बॉट की कतार इसमें दिखाई नहीं देती। प्रतीक्षा में डिप्लॉयमेंट लॉक होता है, लेकिन बॉट आखिरी जाँच और रोक के बीच नया कार्य ले सकता है। पहले `docker exec --user box "$name" hive-telegram-bot --drain`, फिर `hive-telegram-bot --wait-for-idle` से ड्रेन करें और अपडेट चलाएँ। ड्रेन के दौरान नए काम नहीं लिए जाते और नया इंस्टेंस बचे अनुरोध फिर कतार में डालता है। `hive-telegram-bot --status` उन्हें दिखाता है। इसके लिए कमांड का समर्थन करने वाली इमेज लें (#4143)। `examples/redeploy-after-drain.sh` देखें।

```bash
hive-manager deploy --profile ./production.conf --wait 3600 update
hive-manager deploy --profile ./production.conf --force update
```

खाली डिस्क या बैकअप न हो तो `--no-rollback` दें या प्रोफ़ाइल में `keep-rollback=false` सेट करें। नए कंटेनर के चालू होने पर मैनेजर बदला कंटेनर और पुराना `.rollback` हटाकर उनकी इमेज हटाने की कोशिश करता है। नई डिप्लॉयमेंट और टास्क इमेज रहती हैं। Docker इस्तेमाल में या दूसरे टैग वाली इमेज रखता है। नया रोलबैक बचाने वाले अगले अपडेट तक `deploy rollback` उपलब्ध नहीं है। `--keep-rollback` प्रोफ़ाइल बदलता है।

मौजूदा Docker डिप्लॉयमेंट अपनाने से पहले इमेज प्रकार, स्टेट माउंट, कॉन्फ़िगरेशन और स्टार्ट कमांड पहचानें। बैकअप लें और `.hive-mind` लेआउट होने पर उसी स्टेट पथ का प्रोफ़ाइल दें। सिर्फ़ पुराने कंटेनर का स्टेट बदलने से पहले कॉपी करें। `hive-manager deploy --profile PROFILE --adopt --dry-run apply` से कॉन्फ़िगरेशन जाँचें और `--dry-run` हटाकर लागू करें। मैनेजर भविष्य की वापसी और अपडेट के लिए मूल ID रखता है। GitHub क्रेडेंशियल फिर बनाने पर `hive-manager deploy --profile PROFILE auth github` चलाएँ। कस्टम वॉल्यूम और माउंट के लिए Compose इस्तेमाल करें।

<a name="maintenance-and-diagnostics"></a>

## रखरखाव और निदान

हर पैकेज कार्रवाई स्थानीय और मैनेज इंस्टेंस में उपलब्ध है। विकल्पों के लिए कमांड का `--help` लें।

| उद्देश्य              | वर्तमान शेल                                 | मैनेज इंस्टेंस                                         |
| ------------------ | ----------------------------------------- | ------------------------------------------------ |
| डिस्क सफ़ाई का प्रीव्यू | `hive-manager cleanup --dry-run`          | `hive-manager deploy cleanup --dry-run`          |
| Claude सेटिंग जाँचें    | `hive-manager configure-claude --verify`  | `hive-manager deploy configure-claude --verify`  |
| एजेंट सेटिंग का ऑडिट   | `hive-manager audit-config`               | `hive-manager deploy audit-config`               |
| Screen सत्र सूची     | `hive-manager screens --list`             | `hive-manager deploy screens --list`             |
| मॉडल कैटलॉग देखें      | `hive-manager models --tool codex --json` | `hive-manager deploy models --tool codex --json` |
| लिंक इश्यू का मिलान   | `hive-manager close-linked-issues --help` | `hive-manager deploy close-linked-issues --help` |
| कार्य रिकॉर्ड देखें     | `hive-manager tasks list --running`       | `hive-manager deploy tasks list --running`       |

`deploy status` इंस्टेंस का सारांश देता है, `deploy logs` Docker लॉग विकल्प लेता है और `deploy doctor` जगह, Docker व पैकेज रनटाइम जाँचता है। सीमित होस्ट और टास्क स्टोरेज के लिए `deploy disk` और संसाधन, एग्ज़िट और OOM के लिए `deploy diagnose` लें। `deploy start`, `stop` व `restart` कंटेनर सँभालते हैं। systemd होस्ट में `deploy docker-service status` डेमन जाँचता है और `deploy docker-service start` चालू करता है। `deploy reboot --confirm` होस्ट अनुमति से रीबूट माँगता है। `audit-config --repair` ग्लोबल एजेंट सेटिंग सुधारता और समर्थित अतिरिक्त कॉन्फ़िगरेशन अलग रखता है।

<a name="profile-scoped-auto-fix"></a>

### प्रोफ़ाइल तक सीमित ऑटो-फ़िक्स

`deploy auto-fix` Linux Docker डेमन होस्ट पर Node.js 24.15.0 या बाद के संस्करण और स्थानीय Unix सॉकेट के साथ चलाएँ। होस्ट और डिप्लॉयमेंट पर एक ही मैनेजर रिलीज़ रखें। कार्य जाँच `box` उपयोगकर्ता करता है। Docker टास्क रिकवरी को उसी इंस्टेंस से डेमन और स्टोरेज दिखने चाहिए। रिकॉर्ड सुधार के लिए start-command 0.44.0–0.48.0, 1.0.0–1.0.4, 1.1.0–1.1.2, 1.2.1 या 1.2.2 चाहिए। root से `flock` के साथ apply और status चलाएँ। वैकल्पिक डेमन स्टार्ट को systemd और डिफ़ॉल्ट सॉकेट चाहिए। सामान्य प्रोफ़ाइल और OpenSSH रूट विकल्प दें। प्रोफ़ाइल चुने होस्ट पर पढ़ी जाती है।

प्रीव्यू JSON में अपटाइम, सीमित जर्नल गिनती और Docker स्थिति देता है। होस्ट मेमोरी और होस्ट, डिप्लॉय स्टेट, रसीद और डेमन वाले फ़ाइल सिस्टम के उपलब्ध ब्लॉक और inode देखता है। सहेजे स्टोर में कार्य, देखे वॉचर, पुराने अटैचमेंट और बिना रिकॉर्ड के सक्रिय Docker कंटेनर दिखाता है। वॉचर का अवलोकन उस समय की प्रोसेस जाँच है। चलते रिकॉर्ड का वॉचर न मिले तो ऑपरेटर समीक्षा करें। मौजूदा कंटेनर और वॉचर बने रहते हैं।

हर रन की नीति दें। ऑटो-फ़िक्स डिफ़ॉल्ट में निरीक्षण करता है। वैकल्पिक बदलाव इस क्रम में होते हैं।

1. `--start-docker` बंद systemd Docker सेवा चालू करने देता है। `--start-instance` मौजूदा बंद इंस्टेंस चलाता है। बाद के चरण अभी दिखाई न दें तो दोनों शुरूआत अलग मंज़ूर करें। स्टार्ट के बाद नया प्रीव्यू देखें।
2. `--cleanup-preview UUID` इस प्रोफ़ाइल और कंटेनर के आखिरी पूरे `deploy cleanup --scoped --instance-only --dry-run` प्रीव्यू की फ़ाइल सूची मंज़ूर करता है। इसमें चुने इंस्टेंस की राइटेबल लेयर के योग्य APT कैश हैं। वर्कर हटाने से पहले मेमोरी और पहचान जाँचता है। UUID देने से पहले स्टेटस और प्रीव्यू देखें। निजी रसीद पढ़ने के लिए इस प्रीव्यू को root से चलाएँ।
3. सुरक्षित ढंग से सुधारे जा सकने वाले डिटैच्ड रिज़्यूम के लिए `--repair-record UUID` दोहराएँ। ऑटो-फ़िक्स कंटेनर दोबारा जाँचता है और वॉचर मिले तो छोड़ता है। मंज़ूरी से पहले `tasks status UUID` से मौजूदा प्रयास जाँचें।
4. `--recover-limit COUNT` पुष्टि किए गए मेमोरी फ़ेल्यर की अधिकतम 10 पहली रिट्राई देखता है। Telegram एलियस की ज्ञात विफलता या बाद के योग्य प्रयास के लिए `--recover-execution UUID --recover-attempt NUMBER [--max-resumes COUNT]` लें। सक्रिय, रुके, बॉट द्वारा ट्रैक, वॉचर वाले या पुराने प्रयास छोड़ दिए जाते हैं। हर लॉन्च से पहले बंद कंटेनर की पहचान और स्नैपशॉट जगह जाँची जाती है। रसीद रिज़्यूम की स्वीकृति और प्रयास संख्या रखती है। आखिरी नतीजा `deploy tasks status UUID` से देखें।

प्रीव्यू और apply में वही नीति फ़्लैग रखें। मंज़ूरी डाइजेस्ट से पहले `phases`, `blockers`, `actions` पढ़ें। null मंज़ूरी में बदलाव प्रस्तावित नहीं है। डाइजेस्ट डिप्लॉयमेंट, बूट और समीक्षित कार्रवाई से जुड़ा है। apply हर बदलाव से पहले योजना, इंस्टेंस और संसाधन जाँचता है। रोके गए उम्मीदवार के रहते अन्य कार्रवाई हो सकती है। apply पूरा होने पर भी सभी अवरोध देखें।

```sh
hive-manager deploy --profile /etc/hive/staging.profile auto-fix --recover-limit 2
sudo hive-manager deploy --profile /etc/hive/staging.profile auto-fix --recover-limit 2 --apply sha256:PLAN_SHA256
sudo hive-manager deploy --profile /etc/hive/staging.profile auto-fix --status
sudo hive-manager deploy --profile /etc/hive/staging.profile auto-fix --status --run RUN_UUID
```

Apply रन ID देता है और वर्कर होस्ट पर चलता रहता है। वह इंस्टेंस नाम की एक्सक्लूसिव लॉक रखता है और `/var/lib/hive-manager/auto-fix/<name>/` में निजी स्थायी रसीदें लिखता है। SSH टूटने पर नया apply देने से पहले स्टेटस देखें। होस्ट या वर्कर रुक जाए तो `interrupted` रसीद की `running` कार्रवाई हो चुकी हो सकती है। `uncertain` रसीद में बदलाव की पुष्टि नहीं हुई। Docker पहचान, सफ़ाई जॉब, प्रयास और वॉचर का लाइव स्टेट से मिलान करें। फिर नया प्रीव्यू `--after-interruption RUN_UUID` के साथ लागू करें। पूरी कार्रवाई पुरानी रसीद में रहती है। आखिरी पूरे डाइजेस्ट को फिर देने पर वही रसीद मिलती है।

स्टेट या कैश लौटाने के लिए सफ़ाई या सुधार से पहले डिप्लॉयमेंट बैकअप रखें। सक्रिय काम बचेगा यह देखकर चालू इंस्टेंस रोक सकते हैं। साझा होस्ट पर डेमन बदलाव अलग देखें। सुधरा एक्ज़ीक्यूशन चलते समय उसका वॉचर रखें। रिज़्यूम की जाँच सुरक्षित कंटेनर और प्रयास इतिहास से करें, और ज़रूरत पर मौजूदा पॉज़ या स्टॉप प्रक्रिया लें। सफ़ाई में मंज़ूर कैश हटते हैं। ज़रूरत पर कॉपी लौटाएँ या कैश फिर भरें।

होस्ट, नीति, शेड्यूल और घटना गंतव्य कॉलर में रखें। प्रकाशन को नीचे दिए एकल या बैच कमांड से अलग स्वीकृत करें। डिप्लॉयमेंट होस्ट पर JavaScript कॉलर `@link-assistant/hive-mind/hive-manager` से `previewAutoFix(options)`, `applyAutoFix(options, approval, { afterInterruption })` और `getAutoFixStatus({ name }, { runId })` इंपोर्ट कर सकते हैं।

<a name="scoped-tool-maintenance"></a>

### सीमित दायरे में टूल रखरखाव

डिफ़ॉल्ट में हर कार्रवाई का प्रीव्यू और stdout पर JSON रसीद मिलती है। शेड्यूलर या घटना रिपोर्ट के लिए उसे रखें। योजना देखकर कार्रवाई के बाद `--apply` लगाएँ।

```bash
hive-manager deploy --profile PROFILE update-dependencies gh-upload-log
hive-manager deploy --profile PROFILE update-dependencies --apply gh-upload-log
hive-manager deploy --profile PROFILE update-dependencies --all
```

निर्भरता कमांड चुने डिप्लॉयमेंट में `box` से Bun चलाता है। `BUN_INSTALL_GLOBAL_DIR` सेट हो तो उसे, वरना `BUN_INSTALL` या `~/.bun` की ग्लोबल डायरेक्टरी लेता है। प्रीव्यू Bun के प्रस्तावित संस्करण दिखाता है। लागू करने से पहले मौजूद `package.json`, `bun.lock`, `bun.lockb` का `~/.hive-mind/state/tool-maintenance/dependency-backups/` में बैकअप होता है। रसीद पथ, पहले और बाद के संस्करण, चेकसम और Bun आउटपुट देती है। विफलता पर बैकअप रहता है। रोलबैक में मूल Bun ग्लोबल डायरेक्टरी में मैनिफ़ेस्ट और लॉक प्रारूप लौटाएँ, विफल अपडेट में बनी और मूल null चेकसम वाली लॉकफ़ाइल हटाएँ, फिर बहाल फ़ाइलों से इंस्टॉल करें। इस डायरेक्टरी को स्थायी स्टेट माउंट में रखें।

अन्य दो कार्रवाई Linux Docker होस्ट पर root से चलाएँ। Hive Mind मैनेजर और Python 3.11 या बाद का संस्करण चाहिए। SSH के लिए अधिकृत root लक्ष्य `--host` से चुनें। `tool-services` को Linux pidfd चाहिए।

```bash
hive-manager deploy --profile PROFILE global-tools --policy /etc/hive-mind/stage-tools.json
hive-manager deploy --profile PROFILE global-tools --policy /etc/hive-mind/stage-tools.json --apply
hive-manager deploy --profile PROFILE tool-services --tools codex,claude
hive-manager deploy --profile PROFILE tool-services --tools codex,claude --apply
```

अनुमति सूची Docker होस्ट पर रखें। प्रोफ़ाइल के सापेक्ष `tool-policy=stage-tools.json` दे सकते हैं। `codexMcp` और `claudeMcp` ऑब्जेक्ट स्वीकृत नाम को उसी टूल के सटीक रजिस्ट्रेशन से जोड़ते हैं। यह नमूना प्रकाशित Control Center आर्ग्युमेंट के साथ दोनों टूल के लिए Playwright मंज़ूर करता है।

```json
{
  "codexMcp": {
    "playwright": {
      "command": "npx",
      "args": ["-y", "@playwright/mcp@latest", "--isolated", "--headless", "--no-sandbox", "--timeout-action=600000", "--viewport-size", "1920x1080"]
    }
  },
  "claudeMcp": {
    "playwright": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "@playwright/mcp@latest", "--isolated", "--headless", "--no-sandbox", "--timeout-action=600000", "--viewport-size", "1920x1080"]
    }
  }
}
```

खाली अनुमति सूची में `{}` दें। Hive Mind टास्क-लॉन्च नीति चलाने वाली डिप्लॉयमेंट को कार्य लेने से पहले नीति भी पूरी करनी है। साझा होस्ट में root और सिस्टम परत की नीति मिलाएँ। ऑडिट बॉट उपयोगकर्ता, बॉट root और होस्ट root के होम तथा होस्ट और डिप्लॉयमेंट की मैनेज की गई Codex और Claude सेटिंग देखता है। यह स्टॉक Codex सिस्टम स्किल, क्रेडेंशियल, सत्र इतिहास, कार्य सेटिंग और मैनेज अनुमति सीमाएँ बचाता है। apply मूल कॉन्फ़िग और हटे एक्सटेंशन root-मात्र क्वारंटीन `/var/lib/hive-manager/tool-maintenance/quarantine/` में रखता है। बाइंड की गई एकल फ़ाइल वहीं लिखी जाती है। ऑडिट ड्रिफ़्ट या असुरक्षित कॉन्फ़िग पर गैर-शून्य निकलता है। बचे उल्लंघन पर apply भी ऐसा करता है।

सेवा सफ़ाई ज्ञात मैनेज Codex app-server, अपडेटर और अनाथ Claude ब्राउज़र हेल्पर चुनती है। `--include-host` से होस्ट के योग्य हेल्पर भी लें। रसीद सक्रिय या अवर्गीकृत कार्य, अग्रभूमि टूल, नियंत्रण टर्मिनल, मालिक और वर्कर की संतान जैसे अवरोध देती है। वर्तमान start-command स्टोर बिना रीकन्साइल या कैश रिफ़्रेश पढ़ा जाता है। हर सिग्नल से पहले डिप्लॉयमेंट, कार्य स्थिति और वही प्रोसेस जाँचे जाते हैं। पहले अपडेटर रुकता है, फिर योग्य हेल्पर को SIGTERM और ज़रूरत पर दोबारा जाँचकर SIGKILL मिलता है।

समर्थित डिप्लॉयमेंट और होस्ट रिलीज़ पर Control Center शेड्यूलर निर्भरता, ग्लोबल टूल और सेवा रखरखाव इन कमांड पर ला सकता है। पहले स्टेजिंग में JSON प्रीव्यू का रनबुक से मिलान और बैकअप, संरक्षित दायरे व सेवा अवरोध सत्यापित करें। पिन इमेज का रोलआउट उसकी पिन निर्भरताएँ लौटाता है। [कतार कार्य वर्गीकरण](../../tests/queue-work-accounting-4021.test.mjs) निष्क्रिय डेमन को एडमिशन से अलग गिनता है।

`tasks status ID`, `tasks stop ID` और `tasks report --collect ID` के साथ सत्र का UUID, निष्पादन का UUID या रिपॉज़िटरी, इश्यू या PR का URL दें। URL सभी मेल खाते कार्यों को UUID के क्रम में चुनता है। केवल सक्रिय कार्य रोके जाते हैं। `--output-format json`, `text` या `links-notation` चुनें। JSON में URL के लिए सूची और UUID के लिए एक ऑब्जेक्ट मिलता है। कार्य समाप्त होने की पुष्टि से पहले `launchPending` और `stopPending` देखें।

Docker में `tasks stop ID --stop-timeout 2` दो सेकंड बाद कार्य को बलपूर्वक रोकता है। डिफ़ॉल्ट तीन सेकंड है। `HIVE_MIND_STOP_TIMEOUT_SECONDS` से अधिकतम 60 सेकंड तय कर सकते हैं। तुरंत रोकने के लिए `--force` लगाएँ। Telegram में `/stop URL` कार्य रोकता है, `/stop URL --force` तुरंत रोकने का अनुरोध करता है और अकेला `/stop` चैट में नए कार्य लेना रोकता है।

प्रतीक्षारत Codex कार्य लॉगिन फ़ाइल के पास एक साझा रजिस्टर इस्तेमाल करते हैं। लॉगिन बदलने पर, समय-समय पर कोटा जाँचने पर और सीमा रीसेट होने पर पहुँच सत्यापित होती है। लॉगआउट साझा क्रेडेंशियल हटाता है। यदि नया लॉगिन सत्यापित है लेकिन डेमन पहुँच रद्द होने की सूचना देता है, तो नया लॉगिन बनाए रखें, `codex app-server daemon restart` चलाएँ, क्लाइंट दोबारा खोलें और पहुँच जाँचें। [Codex #69820](https://github.com/openai/codex/issues/69820) और [#54184](https://github.com/openai/codex/issues/54184) देखें।

`tasks report` स्थिति और एग्ज़िट व मेमोरी साक्ष्य समेत हाल की विफलता JSON में देता है। लाइव कार्य के लिए `tasks attach ID --read-only`, सहेजे काम को रीस्टार्ट करने के लिए `tasks resume ID` और चल रहे रिकॉर्ड व वॉचर मिलाने के लिए `tasks resume-all` लें। `tasks cleanup-dry-run [ID]` पुराने रिकॉर्ड या कंटेनर सफ़ाई का प्रीव्यू है और `tasks cleanup [ID]` उसे करता है। `tasks alias` व `tasks rename` नाम सँभालते हैं। `tasks upload-log ID` सैनिटाइज़ किया अपलोड चलाता है। क्रिया और आर्ग्युमेंट इंस्टॉल किए [start-command](https://github.com/link-foundation/start) पर निर्भर हैं।

चुने हुए प्रारूप में नवीनतम रिकॉर्ड देखने के लिए `tasks list --limit NUMBER` चलाएँ। Hive Mind इमेज में मूल start-command 1.2.2 है। संस्करण 1.2.1 में कंटेनर का पुनर्प्राप्त आरंभ समय सहेजने के लिए नीचे दी गई संगतता स्क्रिप्ट का उपयोग करें। start-command 1.0.4 या 1.1.0–1.1.2 में स्थानीय लॉन्चर बंद होने के बाद `tasks status`, `$ --status` और `$ --list` लंबित लॉन्च का रिकॉर्ड ठीक करते हैं। ये कमांड Docker के निष्पादन और सत्र लेबल, कंटेनर की पहचान और शुरू व समाप्त होने के समय की जाँच करते हैं। फिर स्टोर लॉक लेकर एग्ज़िट कोड और समय सहेजते हैं और `launchPending` हटाते हैं। अगर लॉन्चर सक्रिय है, Docker निकास की पुष्टि नहीं कर पाता, रिकॉर्ड बदल गया है या लॉक व्यस्त है, तो रिकॉर्ड जस का तस रहता है।

1.1.0–1.1.2 में हर जाँच बिना स्टोर लॉक लिए हटाने और विराम की जानकारी जर्नल में लिखती है। यह तुरंत पढ़ी जा सकती है और अगली बार लिखते समय स्टोर में सहेजी जाती है। 1.0.4 में स्टोर व्यस्त हो तो यह लेखन छोड़ दिया जाता है। Links मिरर का अलग लॉक है। Docker लॉन्च रोकने से पहले लॉक पाने का दोबारा प्रयास होता है। अंतिम लेखन भी विफल हो तो रुकने की रसीद से अगली क्वेरी कंटेनर हटने के बाद भी रिकॉर्ड ठीक कर सकती है। निदान के लिए `START_DEBUG=1` सेट करें। `LAUNCH_PERSISTENCE_FAILED` पर सत्र या निष्पादन ID से `tasks report --incident ID` चलाकर Docker निकास के साथ लॉक की त्रुटि देखें।

अलग होस्ट पर npm से start-command 1.0.4 या 1.1.0–1.1.2 इंस्टॉल किया है तो इंस्टॉल किए गए Hive Mind पैकेज से यही पैच लगाएँ। स्क्रिप्ट 0.48.0 और 1.0.0 से 1.0.2 तक के संस्करणों के लिए सफ़ाई और निकास के साक्ष्य से जुड़े पुराने सुधार भी देती है।

```bash
npm_root="$(npm root -g)"
bash "$npm_root/@link-assistant/hive-mind/src/hive-manager/task/apply-start-command-fixes.sh" "$npm_root/start-command"
```

विफल Docker कार्य का कंटेनर हटाने से पहले `tasks backup-container CONTAINER --output NEW_DIRECTORY` से बचाएँ और `tasks cleanup-backed-up NEW_DIRECTORY` का प्रीव्यू देखें। `--apply SHA256` में मंज़ूरी डाइजेस्ट देने पर बैकअप चेकसम और पहचान की फिर जाँच के बाद सटीक बंद कंटेनर हटता है। पुराने बिना लेबल कंटेनर के लिए `--execution UUID` बैकअप में लगाएँ। मैनेजर रिकॉर्ड में कंटेनर, सत्र और एग्ज़िट कोड मिलाता है। `deploy tasks` के लिए पर्याप्त जगह वाला स्थायी माउंट चुनें। निजी बैकअप फ़्लैट फ़ाइल सिस्टम है। `tar -tzf NEW_DIRECTORY/filesystem.tar.gz` से देखें। माउंट डेटा और लॉग अलग रखें। [Docker export](https://docs.docker.com/reference/cli/docker/container/export/)

<a name="host-storage-reporting-and-cleanup"></a>

### होस्ट स्टोरेज रिपोर्ट और सफ़ाई

`hive-manager deploy disk` फ़ाइल सिस्टम क्षमता और inode, Docker इमेज-वॉल्यूम, चुना डेमन डेटा और पथ, राइटेबल लेयर और लॉग दिखाता है। रुके और बंद कार्य भी शामिल हैं। `disk` से पहले `--name` और डिप्लॉयमेंट प्रोफ़ाइल देकर कंटेनर को बॉट रिकॉर्ड और इश्यू या PR URL से मिलाएँ। स्टोर की पठन सीमा 16 MiB है। कुल अवधि `--budget SECONDS` से तय करें, डिफ़ॉल्ट 60 सेकंड और अधिकतम 180। JSON में अनुपलब्ध मान `null` हैं और कारण `issues` में हैं। लेयर और वॉल्यूम के लिए Linux डेमन होस्ट पर स्टोरेज अनुमति लें। Docker का विस्तृत स्कैन `disk --docker-summary` से करें।

Linux डेमन होस्ट पर root से दायरे वाली सफ़ाई चलाएँ। Node.js 24.15.0 या बाद का संस्करण, स्थानीय Docker Unix सॉकेट और `flock` चाहिए। कार्य में हटाने के लिए Node.js 24.15.0 या बाद का संस्करण, सत्यापित ओवरले राइटेबल लेयर और सत्यापनीय cgroup v2 फ़्रीज़र चाहिए। वर्कर स्कैन से पहले पिन किया disk-space-saviour आर्काइव जाँचता है और एक बार में एक दायरा लेता है।

```sh
hive-manager deploy cleanup --scoped --dry-run
hive-manager deploy cleanup --scoped --status
hive-manager deploy cleanup --scoped --apply PREVIEW_ID
hive-manager deploy cleanup --scoped --status
```

डिफ़ॉल्ट प्रीव्यू है। लागू करने से पहले पूरा स्टेटस और दर्ज `previewFile` देखें। apply फिर स्कैन करके प्रीव्यू से मेल खाती स्वीकृत फ़ाइलें लेता है। रुके या बंद कार्य, माउंट डेटा, Docker व containerd स्टोरेज, सक्रिय फ़ाइलें और केवल इमेज वाली फ़ाइलें छूटती हैं। डायरेक्टरी का स्वामित्व रहता है। वर्कर लॉक रखता है और `/var/lib/hive-manager/scoped-cleanup` में स्थिति लिखता है। SSH टूटने पर `--status` देखें। संसाधन दबाव पर रुकने, बाधा या आंशिक apply के बाद नया प्रीव्यू चाहिए। उपलब्ध होस्ट मेमोरी 1,536 MiB, डेमन RSS अधिकतम 2,560 MiB और सीमित cgroup में 256 MiB हेडरूम चाहिए। अनुमान लेने से पहले हर दायरे का परिणाम देखें।

<a name="failed-task-preservation"></a>

### विफल कार्य सुरक्षित रखें

डेमन होस्ट के बंद ओवरले कंटेनर के लिए root से `hive-manager deploy tasks preserve-layer CONTAINER --output NEW_DIRECTORY` लें। पुराने बिना लेबल कंटेनर के लिए `--execution UUID` दें। निजी रसीद में मूल राइटेबल लेयर tar, संख्यात्मक मालिक, मोड, ACL और एक्सटेंडेड एट्रिब्यूट, कंटेनर तथ्य, start-command रिकॉर्ड, कार्य लॉग और Docker stdout/stderr हैं। `container.json` की सूची से माउंट डेटा अलग रखें। बेस फ़ाइल सिस्टम के ऊपर लेयर समझने के लिए मूल इमेज रखें। इसमें whiteout और ओवरले मेटाडेटा हो सकते हैं। ओवरले समझने वाली बहाली चाहिए।

`hive-manager deploy tasks cleanup-preserved NEW_DIRECTORY` से सहेजी फ़ाइलें और लाइव कंटेनर जाँचें। `--apply SHA256` में प्रीव्यू डाइजेस्ट से केवल वही बंद कंटेनर हटाएँ। फ़्लैट फ़ाइल सिस्टम एक्सपोर्ट के लिए `tasks backup-container` लें।

सामान्य रूप से `deploy disk` और `deploy tasks preserve-layer` चुने हुए डिप्लॉयमेंट से कार्य रिकॉर्ड पढ़ते हैं। डेमन होस्ट का स्टोर चुनने के लिए `--local-records` दें। पढ़ने में त्रुटि पर स्टोर अपने आप नहीं बदलता। हटाने से पहले मैनेजर लेयर की नई और बदली हुई फ़ाइलें जाँचता है। बदलाव होने पर लेयर को नई डायरेक्टरी में फिर से सहेजें। हटाने का परिणाम अनिश्चित हो तो दोबारा प्रयास से पहले पूरा कंटेनर ID जाँचें।

`tasks recover-failed` पुष्ट मेमोरी ख़त्म होने वाले डिटैच्ड Docker कार्यों की पहली रिट्राई दिखाता है। सक्रिय या रुके परिवार, Telegram से ट्रैक कार्य, start-command में ऑपरेटर स्टॉप और बाद में सफल हुए कार्य छूटते हैं। रीस्टार्ट के बाद बॉट को मिलान करने दें और लागू करने से पहले `tasks status UUID` से नया प्रयास देखें।

एक्ज़ीक्यूशन UUID और विफल प्रयास संख्या से 127 पर निकला Telegram solve एलियस या बाद की पुष्ट मेमोरी विफलता चुनें। डिप्लॉयमेंट नीति के अनुसार `--max-resumes` रखें, डिफ़ॉल्ट 1 और अधिकतम 10 है। दर्ज ऑटो रीस्टार्ट भी गिने जाते हैं। उदाहरण दूसरा प्रयास देखते हैं और एक और रिट्राई देते हैं।

```bash
hive-manager tasks status UUID
hive-manager tasks recover-failed --execution UUID --attempt 2 --max-resumes 2
hive-manager tasks recover-failed --execution UUID --attempt 2 --max-resumes 2 --apply --wait 60
```

`snapshot` बंद कंटेनर की राइटेबल लेयर बाइट, आवश्यक बाइट (दोगुनी लेयर और 10 GiB) और इमेज स्टोर फ़ाइल सिस्टम में न्यूनतम उपलब्ध बाइट बताता है। रिकवरी वहीं चलाएँ जहाँ डेमन स्टोरेज दिखे। डेमन डिप्लॉयमेंट के भीतर हो तो `deploy tasks` लें। `--apply` start-command को देने से ठीक पहले प्रयास, कंटेनर और जगह फिर देखता है। एलियस रिकवरी मूल आर्ग्युमेंट और एलियस का टूल लेकर `solve` चलाती है। सीमित लॉग टेल में टूल सत्र ID मिले तो वह पुराना `--resume` बदलता है। `--wait SECONDS` चालू प्रयास ट्रैक करता है। रोका, विफल या अधूरा होने पर गैर-शून्य निकास मिलता है।

ऑपरेटर समीक्षा वाले पुराने रिकॉर्ड के लिए [Control Center रिकवरी और रिपोर्ट रनबुक](https://github.com/link-assistant/hive-mind-control-center/issues/1) रखें। कार्रवाई से पहले प्रीव्यू और `tasks status` देखें।

`tasks check-uploads` समान उपयोगकर्ता के Linux अपलोड और सैनिटाइज़ेशन प्रोसेस सैंपल करता है। डिफ़ॉल्ट कम से कम 30 मिनट पुराने, तीन सेकंड में एक CPU के औसत 80% और बिना देखी I/O प्रगति वाले प्रोसेस चिह्नित होते हैं। `--terminate PID` पहचान और प्रगति फिर जाँचकर सिग्नल देता है।

डिटैच्ड Docker रिज़्यूम चल रहा हो और रिकॉर्ड में पुराना समाप्त प्रयास हो तो `tasks repair-records [UUID]` चलाएँ। प्रीव्यू लेबल, स्टार्ट टाइम, स्नैपशॉट और मूल कमांड देखता है। `--apply` योग्य स्नैपशॉट अपनाकर पूरा होने का वॉचर जोड़ता है। start-command 0.44.0–0.48.0, 1.0.0–1.0.4, 1.1.0–1.1.2, 1.2.1 या 1.2.2 स्टोर समर्थित हैं। पहले से एक्ज़ीक्यूटिंग रिकॉर्ड के लिए `tasks resume-all` लें।

`tasks report --group` दोहराई विफलता गिनता है, जिनमें बाद में सफल हुए कार्य भी हैं। समूह बैकएंड, प्रकार और एग्ज़िट कोड से बनते हैं। `tasks report --incident UUID --attempt NUMBER --destination OWNER/REPO` एक पुष्टि की गई घटना दिखाता है, डिफ़ॉल्ट नवीनतम प्रयास है। खुले इश्यू वाली विफलता के लिए `--follow-up ISSUE_NUMBER` जोड़ें। JSON देखकर `--publish REVIEW_DIGEST` से इश्यू या मंज़ूर टिप्पणी दें। रिपोर्ट में ID, समय, बैकएंड, एग्ज़िट और प्रकार हैं। लॉग अलग से `tasks upload-log ID` से अपलोड करें।

लॉन्चर की `LAUNCH_PERSISTENCE_FAILED` चेतावनी का अर्थ है कि Docker ने कंटेनर शुरू किया, लेकिन लॉन्चर निष्पादन रिकॉर्ड सहेज नहीं सका। मैनेजर सत्र और उसके निष्पादन को एक बार गिनता है और विफलता को `launch-persistence-failed` समूह में रखता है। `--collect` या `--incident` के साथ कोई भी UUID दें। निष्पादन रिकॉर्ड उपलब्ध होने पर दोनों एक ही प्रयास दिखाते हैं। सिर्फ़ सत्र रिकॉर्ड हो और एग्ज़िट कोड न हो तब भी आप विफल लॉन्च की घटना का प्रीव्यू देख सकते हैं।

साक्ष्य में लॉन्च की चेतावनी और लॉग उपलब्ध होने पर `zeroTurns` फ़्लैग मिलता है। अगर लॉन्च रुक गया, अवरोधक स्टार्ट गेट नहीं खुला और कमांड चलने का कोई संकेत नहीं है, तो `taskNeverStarted` भी सेट होता है। समय सीमा वाला गेट अपने आप खुल सकता है। घटना के प्रीव्यू में सिर्फ़ चेतावनी के ज्ञात फ़ील्ड और पहचानी गई डेटाबेस लॉक त्रुटि शामिल होती है। अन्य डायग्नोस्टिक संदेश हटा दिए जाते हैं।

`tasks report --group --by-signature` खाली रिपॉज़िटरी, बदला चेकआउट, रीस्टार्ट बजट और Codex आउटपुट सीमा जैसे ज्ञात सॉल्वर नतीजे भी समूहित करता है। हर प्रयास की आखिरी 512 KiB तक पढ़ता है। वजह तय न हो तो बिना सिग्नेचर का समूह मिलता है।

`tasks report UUID [--attempt NUMBER]`, `tasks report --collect UUID [--attempt NUMBER]` का छोटा रूप है और चुने प्रयास का अधिकतम 4 MiB लॉग देखता है। इसमें विफलता की पहचान, छोटी सफल रन, रिट्राई और रीकनेक्ट गिनती तथा दोहराए कमांड, MCP कॉल या संदेश आते हैं। परिणाम में वर्ग और गिनती हैं, मूल लॉग पंक्तियाँ नहीं। पुराने प्रयास अलग करने के लिए सहेजे लॉग ऑफ़सेट चाहिए।

बार-बार विफलता के लिए `--follow-up` की जगह `--routes /path/to/routes.json` लें। कमांड वाला परिवेश फ़ाइल पढ़ता है, इसलिए `deploy tasks` पर उसे कंटेनर में रखें। `tasks report --group` से `backend`, `kind`, `exitCode` कॉपी करें और चुनी रिपॉज़िटरी का इश्यू नंबर डालें। वजह-विशिष्ट इश्यू के लिए `tasks report --group --by-signature` से वैकल्पिक `signature` भी लें।

```json
[{ "backend": "docker", "kind": "Memory exhaustion", "exitCode": 137, "issue": 318 }]
```

खुले इश्यू से मिलान में टिप्पणी का प्रीव्यू है। बिना मिलान नया इश्यू दिखता है। `--collect` का वैकल्पिक `signature`, जैसे `codex-oom` या `stream-close-timeout`, केवल समूह वाले मिलान से पहले आता है। सिग्नल-रेंज Docker एग्ज़िट पर होस्ट की जर्नल संबद्धता देखकर `--host-signature NAME` जोड़ें। रिपोर्ट वह संबद्धता लेकर सिग्नेचर से रूट कर सकती है। समीक्षा के बाद इश्यू या साक्ष्य बदलें तो डाइजेस्ट अमान्य है।

पुरानी रिपोर्ट `--reconcile` से देखें। यह चुने रिपॉज़िटरी के इश्यू और टिप्पणियों में सटीक एक्ज़ीक्यूशन और प्रयास मार्कर जाँचता है। Control Center के `auto-fix-reports.json` एक्सपोर्ट के लिए `--legacy-ledger FILE` दें। मिलान प्रीव्यू में प्रकाशन डाइजेस्ट नहीं होता।

```bash
hive-manager tasks report --incident UUID --attempt 2 --destination OWNER/REPO \
  --routes /path/to/routes.json --reconcile --legacy-ledger /path/to/auto-fix-reports.json
```

बंद रूट का प्रीव्यू इश्यू लिंक देता है और बंद होने को इंस्टॉल Hive Mind रिलीज़ से मिलाता है। अलग रिलीज़ के लिए `--installed-version VERSION` लें। रिलीज़ के बाद बंद हो तो सुधार को डिप्लॉय करना बाकी हो सकता है। रिलीज़ तक बंद हो तो संभव रिग्रेशन देखें। नीचे बैच से एक साथ कई बंद रूट देखें और योग्य रिग्रेशन मंज़ूर करें। पहले रिपोर्ट किए प्रयास को मौजूदा GitHub URL मिलता है।

<a name="incident-batch-planning-and-publication"></a>

### घटना बैच की योजना और प्रकाशन

`$ --list --output-format json` से एक्ज़ीक्यूशन स्नैपशॉट सहेजें और लॉग रिकॉर्ड के मालिक वाली मशीन पर रखें। चयन फ़ाइल में समाप्ति की निश्चित अवधि या सटीक UUID और प्रयास संख्या दें।

```json
{
  "window": { "from": "2026-11-20T00:00:00Z", "to": "2026-11-21T00:00:00Z" },
  "installedVersion": "2.48.0",
  "limit": 20
}
```

निचली सीमा शामिल है और ऊपरी सीमा बाहर। विंडो में UUID का `executions` ऐरे भी हो सकता है। सटीक प्रयास के लिए `window` की जगह `"attempts": [{ "uuid": "12345678-1234-1234-1234-123456789abc", "attempt": 2 }]` लें। चला हुआ संस्करण दर्ज करें। सटीक चयन `installedVersion` बदल सकता है और Docker सिग्नल एग्ज़िट के लिए `deploy diagnose` का समीक्षित `hostSignature` ले सकता है। डिफ़ॉल्ट 20 और अधिकतम 100 है। अधिक परिणाम पर योजना सहेजने से पहले विंडो छोटी करें।

```bash
umask 077
hive-manager tasks report-batch plan --records executions.json --selection window.json --output preview.json
```

डिफ़ॉल्ट योजना स्थानीय, केवल मालिक की फ़ाइल है और उसमें प्रकाशन डाइजेस्ट नहीं होता। मौजूदा स्टोर पढ़ने के लिए `--records` छोड़ें। पुष्ट गैर-शून्य एग्ज़िट में बाद में सफल हुए कार्य के पुराने विफल प्रयास भी हैं। मैनेजर सहेजे ऑफ़सेट के अंदर 512 KiB तक देखकर वर्ग और गिनती रखता है। कच्चे लॉग, कमांड और बातचीत योजना व रिपोर्ट से बाहर हैं।

GitHub मिलान के लिए नीति में मंज़ूर रिपॉज़िटरी, अपेक्षित दृश्यता और अनुमत कार्रवाई दें। खाली `allow` ऐरे केवल समीक्षा देता है। खुले रूट से `comment`, बिना मिलान `create-issue`, और योग्य बंद रूट से `regression-issue` बन सकता है। एकल घटना की तरह विफलता समूह से रूट जोड़ें। उपलब्ध फ़ेल्यर सिग्नेचर रिपोर्ट में डिफ़ॉल्ट है। सीमित लॉग का समेकित साक्ष्य जोड़ने को `includeLogEvidence` सेट करें।

```json
{
  "destination": "OWNER/REPO",
  "visibility": "private",
  "allow": ["comment", "create-issue"],
  "routes": [{ "backend": "docker", "kind": "Memory exhaustion", "exitCode": 137, "issue": 318 }],
  "includeLogEvidence": true
}
```

```bash
hive-manager tasks report-batch plan --records executions.json --selection window.json \
  --policy policy.json --legacy-ledger auto-fix-reports.json --output reviewed.json
hive-manager tasks report-batch apply --plan reviewed.json --approve REVIEWED_DIGEST \
  --legacy-ledger auto-fix-reports.json
```

`reviewed.json` में हर कार्रवाई, गंतव्य और रिपोर्ट पढ़कर `sha256:` डाइजेस्ट apply में दें। लेजर Control Center `auto-fix-reports.json` का वैकल्पिक रीड-ओनली निर्यात है। योजना में लिया हो तो लागू करते समय वर्तमान लेजर फिर दें। डुप्लिकेट गंतव्य, इश्यू और टिप्पणी के सटीक मार्कर, पुराना लेजर और मैनेजर स्टेट रसीद से जाँचे जाते हैं।

बंद रूट दर्ज रिलीज़ और इश्यू बंद होने की तारीख दिखाता है। रिलीज़ के बाद बंद हो या कोई तारीख न हो तो रिपोर्ट समीक्षा के लिए रोकें। रिलीज़ तक बंद होना संभव रिग्रेशन है। संबंधित नया इश्यू मंज़ूर करने के लिए `regression-issue` नीति में डालें और नई योजना देखें। मैनेजर लिखने से पहले रूट और रिलीज़ साक्ष्य जाँचता है।

रिट्राई के लिए मंज़ूर योजना और मैनेजर स्टेट साथ रखें। बैच रसीदें `HIVE_MIND_STATE_DIR` या `~/.hive-mind/state` में होती हैं और समान रिपॉज़िटरी वाली योजनाएँ उन्हें साझा करती हैं। आंशिक सफलता पर उसी योजना और डाइजेस्ट से दोहराएँ। पुष्ट रसीदें फिर उपयोग होती हैं और खोई प्रतिक्रिया की लिखाई सटीक मार्कर से मिलाई जाती है। अनसुलझी लिखाई बाद के काम भी रोकती है। इश्यू या टिप्पणी सीधे देखें और मार्कर दिखने पर फिर लागू करें। अधिकृत ऑपरेटर पुष्टि करे कि GitHub ने लिखाई स्वीकार नहीं की, तो केवल उस पेंडिंग रिकॉर्ड को निजी बैकअप में रखकर पुनः प्रयास करें। पुष्ट रसीदें रखें।

Control Center कॉलर `@link-assistant/hive-mind/hive-manager` से `planIncidentBatch` और `applyIncidentBatch` ले सकते हैं। योजना और नीति रिकॉर्ड रखने वाले डिप्लॉयमेंट में रखें और बैच प्रकाशकों के लिए एक स्टेट डायरेक्टरी साझा करें।

<a name="telegram-queue-recovery-review"></a>

### Telegram कतार रिकवरी की समीक्षा

रीस्टार्ट के बाद पुराने और नए वर्बोज़ लॉग निजी डायरेक्टरी में रखें। रीस्टार्ट के आसपास `deploy logs --timestamps` का उपयोग `--until` और `--since` के साथ करें। दोनों में कतार शुरू होने की पंक्ति होनी चाहिए। बॉट के मिलान के बाद `tasks recover-queue --previous previous.log --current current.log` चलाएँ। लाइव कतार, रिकॉर्ड और निर्भरताओं से उम्मीदवार मिलाएँ।

`pending` और `unresolved` दोनों देखें। दूसरी सूची में परस्पर विरोधी आईडी और दूसरी आईडी से संभावित मेल दिखते हैं। एक जैसे संदेश भी अलग अनुरोध हो सकते हैं। दोबारा चलाने से पहले हर अनुरोध का मिलान उसकी सहेजी गई रसीद से करें। केवल लॉग से सभी अनुरोध मिलने की पुष्टि नहीं होती।

मूल अनुरोध अधिकृत चैट या सीमित स्थानीय कॉपी में रखें। स्थानीय समीक्षा के लिए `--include-commands` लगाएँ और आउटपुट फ़ाइल के लिए `umask 077` लें। मेल खाता पाठ मूल संदेश से मिलाकर मालिक से लक्ष्य, टूल, आर्ग्युमेंट, प्रॉम्प्ट और निर्भरताएँ पुष्टि करें। मूल गायब या अस्पष्ट हो तो अधिकृत चैट से लें या मालिक से पूरा अनुरोध पुष्ट कराएँ। उसी चैट से एक बार भेजें और कतार या स्टोर में देखें। घटना रिपोर्ट में एक्ज़ीक्यूशन और प्रयास ID और साफ़ साक्ष्य रखें। मूल अनुरोध और कतार लॉग सीमित समीक्षा में रहें।

Linux Docker होस्ट पर `deploy docker-service live-restore` जाँचता है कि डेमन अनुपलब्ध हो तो कंटेनर चलते रहते हैं या नहीं। `jq` और `flock` वाले systemd होस्ट पर root से `--apply` लगाएँ। यह `/etc/docker/daemon.json` जाँचता और बैकअप लेता है, `docker.service` रीलोड करता है और चलता डेमन जाँचता है। सेटिंग न लगे तो पुरानी फ़ाइल लौटाता है। [Docker लाइव रिस्टोर](https://docs.docker.com/engine/daemon/live-restore/)

लक्ष्य खाते को systemd जर्नल पढ़ने मिले तो `deploy diagnose --since '1 hour ago'` सीमित Docker सेवा और कर्नेल मेमोरी इतिहास जोड़ता है। कंटेनर या डेमन बंद हो तब भी जर्नल रहता है। चलते इंस्टेंस पर `deploy diagnose --task UUID --attempt NUMBER` दोनों क्वेरी को चुने कार्य की अवधि तक सीमित करता है। हर क्वेरी अधिकतम 80 मेल खाते रिकॉर्ड देती है। पूरे प्रयास के एग्ज़िट के पास Docker स्टॉप-स्टार्ट `daemon-restart` से जोड़ा जाता है। `jq` और पुराने बूट का जर्नल हो तो शटडाउन से `host-reboot`, या अचानक अंत से संभावित `host-reset` पहचाना जाता है। घटना में उपयोग से पहले घटनाएँ और जर्नल की पूर्णता देखें। चलते Linux इंस्टेंस में `deploy diagnose --resources` उपलब्ध cgroup v2 मेमोरी, CPU, प्रेशर और PID काउंटर, थ्रेड प्रतीक्षा, सीमित ब्राउज़र प्रक्रिया तालिका व साझा मेमोरी देता है।

अटके ब्राउज़र या एजेंट का कंटेनर PID `deploy exec -- ps -eo pid,comm` से लेकर `deploy diagnose --process PID` चलाएँ। सैंपल के दोनों ओर पढ़े-लिखे बाइट, ऑपरेशन, मौजूदा सिस्टम कॉल और जुड़े Unix स्ट्रीम सॉकेट कतार बाइट लिए जाते हैं। चयनित कंटेनर में `box` से चलता है। सॉकेट कतार के लिए Python 3 से Linux डायग्नोस्टिक इंटरफ़ेस पढ़ता है और अनुपलब्ध रीडिंग चिह्नित होती हैं। अलग Docker टास्क कंटेनर के लिए `deploy --name TASK_CONTAINER diagnose --process PID` दें।

ब्राउज़र उपयोगकर्ता के रूप में उसी Linux प्रोसेस नेमस्पेस में `tasks check-browser PID` से हेडलेस Chromium ट्री सैंपल करें। डेमन वाले कार्य कंटेनर के लिए `deploy --name TASK_CONTAINER tasks check-browser PID`, Docker-in-Docker की संतान के लिए `deploy exec -- docker exec --user box TASK_CONTAINER hive-manager tasks check-browser PID` लें। `--transcript SESSION.jsonl` Claude सत्र व हाल के सबएजेंट कॉल में निष्क्रिय, अधिक CPU वाले Playwright ब्राउज़र को जाँचता है। मंज़ूरी के लिए संपूर्ण सीमित ट्रांसक्रिप्ट चाहिए। `--detached` देखता है कि init ने ब्राउज़र अपनाया या नहीं। गतिविधि देखकर `--terminate sha256:HEX` और उसी ब्राउज़र की मंज़ूरी दें। दोबारा नमूना मेल खाए तो SIGTERM जाता है। बंद करने से खुला पेज हट जाता है।

पैकेज रखरखाव में Hive Mind टर्मिनल क्रेडेंशियल फ़िल्टर लगता है। `deploy logs`, `deploy exec` और बैकअप स्ट्रीम सेवा का आउटपुट ले जाती हैं। साझा करने से पहले उसका निरीक्षण करें।

`archive-session FILE` साफ़ स्थानीय कॉपी stdout में लिखता है। `archive-sessions --repo OWNER/REPO --output NEW_DIRECTORY` निष्क्रिय Claude और Codex सत्र खोजता है, सार्वजनिक स्रोत सत्यापित करता है और साफ़ फ़ाइलें व मैनिफ़ेस्ट रखता है। Codex सत्र मेटाडेटा और Claude चेकआउट स्रोत से रिपॉज़िटरी तय होती है। अपने कार्य पथ के बिना Claude सबएजेंट मूल रिपॉज़िटरी लेता है। एक प्रारूप के लिए `--only claude` या `--only codex` दें। डिफ़ॉल्ट सीमा 20 है। `--min-age MINUTES` से शेड्यूलर की ट्रांसक्रिप्ट और अटैचमेंट निष्क्रियता अवधि रखें, डिफ़ॉल्ट बदलाव के बाद 10 मिनट। ऑपरेटर सत्र समाप्ति सुनिश्चित करे तभी कम करें। 40 MiB से बड़े ट्रांसक्रिप्ट स्ट्रीम में साफ़ होकर रिकॉर्ड सीमा पर अधिकतम 40 MiB के नंबर वाले JSONL भाग बनते हैं, पूरे सेट का एक मैनिफ़ेस्ट और रिविज़न मार्कर है। बहुत बड़ा एक रिकॉर्ड टूल के अनुसार stderr और मैनिफ़ेस्ट `omissions.oversized-record` में आता है। बैच क्षमता सहित अन्य सीमाएँ `omissions` में हैं। Conversation CLI के साथ `--lino` हर भाग की Links Notation कॉपी देता है। निजी सामग्री के लिए प्रकाशन से पहले फ़ाइलें देखें। [Conversation CLI](https://github.com/link-assistant/conversation/tree/e548823507862f237ce58cb2915bf336f29a725c)

तैयार ट्रांसक्रिप्ट से जुड़े साफ़ Claude अटैचमेंट के लिए `--tool-results` दें। निष्क्रिय सामान्य `.txt`, `.log`, `.json`, `.jsonl` में प्रति फ़ाइल 4 MiB और एक निर्यात में 100 अटैचमेंट या 40 MiB इनपुट तक लिए जाते हैं।

```bash
( umask 077; hive-manager --host hive-production deploy archive-session /home/box/.claude/projects/example/session.jsonl > session.redacted.jsonl )
hive-manager archive-sessions --repo link-assistant/hive-mind --output ./session-review --tool-results
```

`archive-publish` सटीक कमिट फ़ाइलें और गंतव्य दृश्यता व डिफ़ॉल्ट शाखा से बँधा डाइजेस्ट देता है। हर फ़ाइल देखकर `--apply` के साथ डाइजेस्ट दें ताकि सामान्य Git कमिट बने। लक्ष्य की डिफ़ॉल्ट शाखा हो और Git पहचान तथा क्रेडेंशियल पुश कर सकें। मैनेजर पुश से पहले स्रोत दृश्यता और फ़ाइलें फिर देखता है। स्टेजिंग में पहचान दस्तावेज़ की जानी जानकारी हटती है और Control Center के ज्ञात एक्सपोज़र वाली रिपॉज़िटरी बाहर रहती है। मैनिफ़ेस्ट और 300 आर्टिफ़ैक्ट तक, कुल 256 MiB और प्रति फ़ाइल 64 MiB है। नंबर वाले JSONL भाग 40 MiB तक और समीक्षा के बाद निजी लक्ष्य के लिए हैं।

```bash
hive-manager archive-publish ./session-review --destination example/session-archive
hive-manager archive-publish ./session-review --destination example/session-archive --apply REVIEW_DIGEST
```

शुरुआती शाखा और README वाला गंतव्य बनाने को रिपॉज़िटरी बना सकने वाले GitHub CLI क्रेडेंशियल से `hive-manager archive-publish --initialize --destination example/session-archive --visibility private` चलाएँ। ज़रूरत अनुसार `public` या `internal` स्पष्ट दें।

बैकलॉग या तय समय पर बैच के लिए `archive-sessions --published-in example/session-archive` लें। मैनेजर पुराने सत्र लॉग डाउनलोड किए बिना गंतव्य का Git इंडेक्स पढ़ता है। समान निर्यात विकल्प और अटैचमेंट वाला प्रकाशित रिविज़न छूटता है ताकि बैकलॉग आगे बढ़े। बदला ट्रांसक्रिप्ट या अटैचमेंट फिर योग्य है। इंडेक्स और समीक्षा किया आर्काइव एक Git कमिट में आते हैं।

cron या systemd टाइमर के लिए `archive-sessions --repo example/project --publish-private example/session-archive` लें। डिफ़ॉल्ट में तीन नए रिविज़न स्टेज होते हैं, बची पहचान और क्रेडेंशियल जाँचे जाते हैं, पुश से पहले लक्ष्य निजी होना जाँचा जाता है, फिर अस्थायी फ़ाइलें हटती हैं। सत्र डायरेक्टरी के मालिक और लक्ष्य Git व GitHub पहुँच वाले खाते से चलाएँ। हर स्रोत रिपॉज़िटरी का अलग शेड्यूल रखें। मौजूदा लक्ष्य की पुरानी फ़ाइलें रहती हैं। मैनेजर अपने इंडेक्स के रिविज़न गिनता है।

शेड्यूलर `review-required` दे तो उसी निर्यात विकल्प से बैच स्टेज करें। निजी आर्काइव में पहले से इंडेक्स रिविज़न छोड़ने के लिए `--published-in` दें।

```bash
hive-manager archive-sessions --repo example/project --published-in example/session-archive --output ./numbered-review
hive-manager archive-publish ./numbered-review --destination example/session-archive --private
```

सूची की फ़ाइलें देखकर बैच प्रकाशन के लिए `--apply` में डाइजेस्ट दें। फिर शेड्यूलर मार्कर से नंबर वाला रिविज़न छोड़ता है।

स्रोत-विशिष्ट रेडैक्शन के लिए `archive-sessions` को `--known-secrets-file /path/to/private-literals.txt` दें। उसी स्रोत के शेड्यूलर वाले लिटरल लें। फ़ाइल आर्काइव से बाहर और केवल शेड्यूलर खाते के लिए पठनीय रहे। हर पंक्ति में एक UTF-8 लिटरल दें। खाली पंक्ति और बाहरी स्पेस छूटते हैं और regex अक्षर शाब्दिक हैं। `archive-publish` के प्रीव्यू व apply में वही लिटरल सेट चाहिए। अतिरिक्त लिटरल के साथ समीक्षा और तय समय का प्रकाशन निजी लक्ष्य माँगते हैं। अंतिम या बदली फ़ाइल में कोई मिलान प्रकाशन रोकता है।

<a name="import-an-existing-private-archive"></a>

### मौजूदा निजी आर्काइव इंपोर्ट करें

आर्काइव शेड्यूलर रोकें और गंतव्य का मौजूदा कमिट लिखें। इंक्रीमेंटल एक्सपोर्ट के वही स्रोत रूट और `--only`, `--lino`, `--tool-results`, `--min-age`, `--known-secrets-file` सेटिंग इंपोर्ट में लें।

```bash
hive-manager archive-sessions --repo example/project --import-legacy example/session-archive --lino --known-secrets-file /path/to/private-literals.txt
hive-manager archive-sessions --repo example/project --import-legacy example/session-archive --lino --known-secrets-file /path/to/private-literals.txt --apply REVIEW_DIGEST
hive-manager archive-sessions --repo example/project --published-in example/session-archive --output ./first-increment --lino --known-secrets-file /path/to/private-literals.txt
hive-manager archive-publish ./first-increment --destination example/session-archive --private --known-secrets-file /path/to/private-literals.txt
```

प्रीव्यू पुराने मेटाडेटा और रिविज़न मार्कर, छूटने के कारण और डाइजेस्ट से बँधा लक्ष्य कमिट देता है। बेसलाइन मंज़ूर करने से पहले पुराना आउटपुट देखें। इंपोर्ट निष्क्रिय स्रोत से ट्रांसक्रिप्ट SHA-256, घोषित फ़ाइलें और चेकसम मिलाता है तथा माँगे Links Notation और अटैचमेंट का साक्ष्य देखता है। विभाजित ट्रांसक्रिप्ट में लगातार क्रमांक, हर भाग का आकार, चेकसम और माँगी Links Notation कॉपी जाँची जाती है। हर Claude अटैचमेंट का स्रोत हैश और सत्यापित फ़ाइल या भाग चाहिए। प्रीव्यू गुम, बदले और असत्यापित साक्ष्य, अस्पष्ट नीति और बचे लिटरल गिनता है। अधिकतम `--limit` असत्यापित पथ देता है। ऐसे रिविज़न तय विकल्प और आकार में नए एक्सपोर्ट के योग्य हैं। Links Notation, अटैचमेंट या लिटरल बदलने पर अलग रिविज़न बनता है। `--limit` से बैच सीमित करें और योग्य आइटम ख़त्म होने तक प्रीव्यू और apply दोहराएँ।

apply मौजूदा निजी शाखा में सामान्य कमिट से केवल रिविज़न मार्कर जोड़ता है। लक्ष्य या योजना बदले तो नया प्रीव्यू बनाएँ। शेड्यूलर चलाने से पहले `archive-publish --private` से पहले इंक्रीमेंटल बैच को देखें और लागू करें। इतिहास बरकरार है, इसलिए आर्काइव निजी रखें। रोलबैक के लिए शेड्यूलर रोकें और उसी शाखा पर इंपोर्ट कमिट रीवर्ट करें। पुराने README को बेसलाइन रखें। स्रोत सारांश फिर बनाने के लिए स्थानीय चेकआउट लें और Markdown आउटपुट अलग फ़ाइल में दें।

```bash
hive-manager archive-overview ./session-archive --legacy-readme ./legacy-archive-readme.md > ./source-overview.md
```

सारांश पुरानी तालिका के कॉलम और लिंक रखता है और प्रकाशित मैनिफ़ेस्ट से संख्या व स्रोत आकार जोड़ता है। बहुभाग सहित हर रिविज़न एक बार गिना जाता है। पुराने राउंड किए आकारों का योग अनुमान है। बाद के रन में वही ऐतिहासिक README बेसलाइन लें।

<a name="backup-and-restore"></a>

## बैकअप और बहाली

एप्लिकेशन-सुसंगत स्नैपशॉट से पहले इंस्टेंस रोकें। स्टेट फ़ाइलें पढ़ने की अनुमति के साथ बैकअप लें। मालिक कंटेनर उपयोगकर्ता हो सकता है।

```bash
hive-manager deploy --profile ./production.conf backup --output ./hive-state.tar.gz
hive-manager deploy --state-dir ./restored-state restore --input ./hive-state.tar.gz

( umask 077; hive-manager --host hive-production deploy --profile ./hive/production.conf backup --output - > hive-state.tar.gz )
hive-manager --host replacement deploy --state-dir ./restored-state restore < hive-state.tar.gz
```

बैकअप स्टेट डायरेक्टरी का निजी आर्काइव है। शामिल करने वाला कॉन्फ़िग उसी में रखें और अलग फ़ाइलें व Docker वॉल्यूम अलग बचाएँ। इसमें Claude, Codex, एजेंट स्किल, Git, GitHub CLI, Hive Mind सत्र स्टेट और start-command रिकॉर्ड तथा लॉग हैं। क्रेडेंशियल हो सकते हैं। भरोसेमंद आर्काइव नई डायरेक्टरी में बहाल करें और प्रोफ़ाइल लगाने से पहले `box` की पहुँच देखें।

<a name="reviewed-private-bundles"></a>

### समीक्षित निजी बंडल

प्रोवाइडर डेटा और अतिरिक्त स्रोत चुनने के लिए समीक्षित बंडल लें। हर कमांड के Linux होस्ट पर बंडल वाला मैनेजर और Python 3.10+ इंस्टॉल करें। डिप्लॉयमेंट और साझा स्रोत लिखने वाले अन्य प्रोग्राम रोकें। बैकअप लक्ष्य Docker CLI से डिप्लॉयमेंट देखकर चुने पथ कॉपी करता है। बहाली Python और GNU coreutils से ऑफ़लाइन चल सकती है।

- `--provider claude` मौजूद `claude/` और `claude.json` चुनता है। `--provider codex` से `codex/` चुनें। दोनों के लिए विकल्प दोहराएँ।
- `--state` `agents`, `gh`, `git`, `hive`, `start-command`, `start-logs` से मैनेज गैर-प्रोवाइडर स्टेट चुनता है। अन्य ऊपरी एंट्री बाहर हैं।
- `--path NAME=/absolute/path` स्टेट डायरेक्टरी से बाहर की होस्ट फ़ाइल या डायरेक्टरी चुनता है। अलग कॉन्फ़िग या स्पष्ट रूप से जाँचे पथ के लिए लें।
- `--mount NAME=/container/path` डिप्लॉयमेंट कंटेनर के सटीक लक्ष्य से Docker बाइंड या वॉल्यूम चुनता है। अन्य बंद कंटेनर का माउंट `NAME=CONTAINER:/container/path` से लें। नेस्टेड माउंट अलग चुनें। स्टेट से ओवरलैप बाइंड स्टेट या प्रोवाइडर का हिस्सा है।
- `--legacy NAME=CONTAINER:/absolute/path` बंद कंटेनर की राइटेबल लेयर में जोड़ी या बदली फ़ाइल या डायरेक्टरी चुनता है। ओवरलैप करते Docker माउंट पथ बाहर हैं।

योजना पथ, मालिक और मोड, कंटेनर पहचान, बाइंड और बाहर के दायरे रखती है। डेटा पढ़ने से पहले कैप्चर योजना फिर हल करता है। रसीद छूटे सिमलिंक, विशेष फ़ाइल, नेस्टेड होस्ट माउंट और Docker आर्काइव लिंक भी रखती है। योजना, बंडल और रसीद निजी रखें।

```bash
umask 077
set -o noclobber
hive-manager --host hive-production deploy --profile ./hive/production.conf backup --plan \
  --provider claude --mount settings=/run/operator-settings \
  --legacy old-codex=legacy-bot:/home/box/.codex > backup-plan.json
# Review backup-plan.json, then stream the bundle to operator-owned storage.
hive-manager --host hive-production deploy --profile ./hive/production.conf backup \
  --plan-file - --output - < backup-plan.json > hive-private.bundle
hive-manager --host replacement deploy --state-dir ./restored-backup restore \
  --bundle --input - < hive-private.bundle
```

`--plan-file -`, `--output -`, `--input -` की जगह लक्ष्य होस्ट के स्थानीय पथ दें। SSH स्ट्रीम के लिए TTY के बिना stdin और stdout लें। नाम वाला बंडल `0600` मोड में बनता है और फ़ाइल ओवरराइट नहीं करता। stdout लेने वाली ओर कड़ी अनुमति रखें और बंडल रखने से पहले SSH का एग्ज़िट देखें।

नई डायरेक्टरी देने से पहले बहाली हर फ़ाइल का SHA-256 और आर्काइव मेटाडेटा मैनिफ़ेस्ट से मिलाती है। प्रोवाइडर और साझा स्टेट `state/`, नामित अतिरिक्त स्रोत `additional/` और निजी रसीद `MANIFEST.json` में जाते हैं। डायरेक्टरी मोड `0700`, फ़ाइल `0600` है और मौजूद मालिक एक्ज़ीक्यूट अनुमति बचती है। डिफ़ॉल्ट मालिक बहाली उपयोगकर्ता है। विशेषाधिकार वाला ऑपरेटर `--owner UID:GID` से बदले उपयोगकर्ता को मालिक बना सकता है। रसीद देखकर बहाल `state/` को नई प्रोफ़ाइल का स्टेट पथ लें। अतिरिक्त स्रोत समीक्षा के बाद फिर बाँधें।

बंडल में प्रोवाइडर क्रेडेंशियल, ट्रांसक्रिप्ट और सेटिंग हो सकते हैं। लक्ष्य, एन्क्रिप्शन, कुंजी, रिटेंशन और शेड्यूल डिप्लॉयमेंट तय करता है। पहुँच-नियंत्रित स्टोरेज रखें या अपने प्रमाणीकृत एन्क्रिप्शन में स्ट्रीम करें। सार्वजनिक ट्रांसक्रिप्ट के लिए सत्र आर्काइव कमांड और रेडैक्शन समीक्षा लें।

<a name="telegram-mtproto-proxy"></a>

## Telegram MTProto प्रॉक्सी

प्रॉक्सी बॉट के बिना चल सकती है। क्लासिक मैनेज प्रॉक्सी `apply` से बनाएँ या चालू करें। `deploy --adopt proxy --proxy-name NAME apply` पुरानी क्लासिक प्रॉक्सी को मैनेजर लेबल के साथ बनाता है। पुरानी `/data` बाइंड माउंट में कुंजी हो तो पढ़ता है। निजी `--secret-file` भी दे सकते हैं। दी कुंजी माउंट और मैनेजर की सहेजी कुंजी से मिले। पुराना कंटेनर और सेटिंग रोलबैक के लिए रहते हैं।

```bash
hive-manager --host hive-production deploy proxy --port 8443 apply
hive-manager --host hive-production deploy proxy --port 8443 verify
hive-manager deploy proxy --port 8443 --public-host proxy.example.net connect
```

`verify` चालू स्थिति, बाइंडिंग और कंटेनर के नेटवर्क नेमस्पेस से हर Telegram डेटा सेंटर की TCP पहुँच देखता है। Linux Docker होस्ट पर नेमस्पेस अनुमति के साथ चलाएँ। कनेक्शन विफलता `unreachable` है। गुम या अपहुँच नेमस्पेस और गैर-स्थानीय Docker एंडपॉइंट `unavailable` हैं। दोनों सत्यापन रोकते हैं। `connect` कॉलर से सार्वजनिक TCP पहुँच देखता है।

`snapshot` से इमेज, रीस्टार्ट नीति, वर्कर, प्रकाशित बाइंडिंग और कुंजी का SHA-256 रखें। `--check-egress` व `--check-mss` से नेमस्पेस कनेक्टिविटी और IPv4 TCPMSS नियम जोड़ें। `--secret-file` में स्नैपशॉट और तुलना पुरानी कुंजी वहीं से पढ़ते हैं। पथ Docker होस्ट पर है। `compare` लक्ष्य पर बेसलाइन या SSH stdin के लिए `-` लेता है।

```bash
proxy=(hive-manager --host hive-production deploy proxy --port 8443 --proxy-name mtproxy-classic-8443)
observations=(--secret-file /root/.hive-mtproxy-classic-8443/secret --check-egress --check-mss)
"${proxy[@]}" "${observations[@]}" snapshot > proxy.baseline
"${proxy[@]}" "${observations[@]}" compare - < proxy.baseline
```

प्रभावित क्लाइंट नेटवर्क पर पहले से अधिकृत Telegram StringSession और निजी API क्रेडेंशियल से `proxy-test` चलाएँ। Saved Messages में टेक्स्ट आने-जाने की पुष्टि और टेस्ट संदेश हटते हैं। `--media` बाइट-दर-बाइट दस्तावेज़ जाँच जोड़ता है। `--roundtrip-photo` 128 × 128 की निश्चित इमेज भेजता है। `--photo FILE` चुना JPEG या PNG अधिकतम 256 KiB लेता है। दोनों इमेज विकल्प डिकोड आकार और पिक्सेल को री-कम्प्रेशन सहनशीलता से मिलाते हैं। प्रॉक्सी के बिना `--direct` लें।

```bash
hive-manager proxy-test --credentials ./telegram-api.json --session-file ./telegram.session \
  --proxy-host proxy.example.net --proxy-port 8443 --secret-file ./mtproxy.secret \
  --media --roundtrip-photo
```

<a name="compare-routes-on-the-same-client-network"></a>

### उसी क्लाइंट नेटवर्क पर रूट तुलना

`--matrix routes.json` मौजूदा रूट पर चुने टेस्ट क्रम से चलाता है। सीक्रेट फ़ाइलें, जैसे FakeTLS हेक्स कुंजी, मैट्रिक्स के सापेक्ष रखें। एक पोर्ट साझा हो तो उम्मीदवार सक्रिय करके `--route NAME` से एक मैट्रिक्स एंट्री जाँचें।

```json
[
  { "name": "direct", "direct": true },
  { "name": "baseline", "host": "proxy.example.net", "port": 8443, "secretFile": "baseline.secret" },
  { "name": "candidate", "host": "proxy.example.net", "port": 8443, "secretFile": "candidate.secret" }
]
```

पहले बेसलाइन क्लाइंट प्रोब चलाएँ। क्लासिक मैनेज बदलाव में `proxy update` नई इमेज या वर्कर सेटिंग सक्रिय करता है और पुरानी रखता है। FakeTLS जैसी सेटिंग में `docker create`, `--restart unless-stopped`, समीक्षित कॉन्फ़िगरेशन और उसी होस्ट पोर्ट को TCP 443 पर मैप करके बंद उम्मीदवार बनाएँ। दोनों कंटेनर, इमेज ID और बाइंडिंग लागू करने से पहले देखें। पूरे रोलआउट में लक्ष्य, डिप्लॉयमेंट नाम, स्टेट पथ, पोर्ट और प्रॉक्सी नाम एक रखें।

```bash
rollout=(hive-manager --host hive-production deploy --adopt proxy --port 8443 --proxy-name mtproxy-classic-8443)
trial=(--candidate staged-faketls)
"${rollout[@]}" "${trial[@]}" trial-plan > trial.plan
cat trial.plan
"${rollout[@]}" "${trial[@]}" trial - < trial.plan
```

उसी खाते, क्लाइंट नेटवर्क और मीडिया विकल्प से उम्मीदवार प्रोब चलाएँ। हर `proxy-test` JSON रखें। संख्यात्मक अंतर के लिए हर रिपोर्ट में वही रूट नाम दें। `"${rollout[@]}" rollback` पुराने को उसके चालू या बंद स्टेट में लौटाता है और स्टेज किए उम्मीदवार को फिर पुराने नाम पर रखता है। बीच में सक्रियण रुके तो भी यही कमांड लें। उम्मीदवार लाइव टेक्स्ट, दस्तावेज़ और फ़ोटो जाँच पास करे तो `"${rollout[@]}" accept` से पुराने को हटाएँ। बाद की जाँचों के लिए डेटा और इमेज रखें।

<a name="capture-and-compare-tcp-and-application-results"></a>

### TCP और एप्लिकेशन परिणाम कैप्चर और तुलना

एक ही प्रोब अवधि में दोनों बाहरी इंटरफ़ेस पर सीमित क्लासिक pcap लें। `proxy-pcap` पेलोड बाइट, रीट्रांसमिट सेगमेंट और बाइट, डुप्लिकेट ACK, रीसेट और दिशा अनुसार ACK अंतर दिखाता है। तुलनीय फ़्लो में पेलोड और पीयर ACK दोनों दिखे। ऑफ़लोडिंग और कैप्चर हानि माप बदल सकते हैं। पैकेट गिनती के साथ ऐप परिणाम के लिए `proxy-test` JSON को `--probe` से लगाएँ। `--compare` दो रिपोर्ट या दो स्वतंत्र प्रोब मिलाता है।

```bash
( umask 077; hive-manager --host hive-production deploy proxy --port 8443 --interface eth0 --seconds 15 --client-ip 192.0.2.12 capture > server.pcap )
hive-manager proxy-pcap --port 8443 --probe candidate-probe.json client.pcap server.pcap > candidate.json
hive-manager proxy-pcap --compare baseline.json candidate.json
```

<a name="stop-or-remove-legacy-proxy-resources"></a>

### पुराने प्रॉक्सी संसाधन रोकें या हटाएँ

पहचाने गए गैर-मैनेज कंटेनर `mtproxy`, `mtproxy-classic`, `mtproxy-classic-old`, `mtproxy-classic-PORT`, `mtproxy-classic-PORT-old` के लिए `proxy inventory` चलाएँ। systemd और iptables पहुँच वाले Docker होस्ट पर `--legacy-mss` से मूल `mtproxy-mss.service` और उसकी स्क्रिप्ट के नियम देखें। MSS हुक चुनने पर पूरी यूनिट और उसके पोर्ट व MSS नियम शामिल हैं। apply से पहले सभी संसाधन देखें।

```bash
cleanup=(hive-manager --host hive-production deploy proxy)
"${cleanup[@]}" --legacy-mss inventory
"${cleanup[@]}" --select mtproxy --select mtproxy-classic-8443-old --legacy-mss cleanup-plan stop > cleanup.json
cat cleanup.json
hive-manager --host hive-production deploy --adopt proxy cleanup - < cleanup.json
```

`cleanup-plan stop` कंटेनर और पुरानी MSS हुक फ़ाइलें रखकर हुक बंद करता है। `cleanup-plan remove` कंटेनर और चुनी हुक फ़ाइलें हटाता है। दोनों इमेज, कॉन्फ़िग और कुंजी रखते हैं। apply पुरानी योजना अस्वीकार करता और आखिरी Docker व MSS स्टेट देखता है। आंशिक विफलता के बाद नई योजना लें। अस्थायी स्टॉप से बचा कंटेनर चालू और समीक्षित MSS सेवा फिर सक्षम कर सकते हैं।

मैनेजर की IPv4 MSS सीमा के लिए `proxy --port 8443 --mss 1200 mss-unit` systemd यूनिट बनाता है। नियम दोनों दिशाओं में मूल प्रकाशित पोर्ट पर Docker DNAT मिलाते हैं।

<a name="compose-and-helm"></a>

## Compose और Helm

मौजूदा Compose स्टैक और Helm रिलीज़ वही SSH ट्रांसपोर्ट और मैनेजर एंट्री ले सकते हैं।

```bash
hive-manager --host hive-production deploy compose --env-file ./hive/stack.env -f ./hive/compose.yml up -d
hive-manager --host cluster-admin deploy helm list --all-namespaces
```

ये कमांड लक्ष्य की Docker Compose फ़ाइल और Kubernetes कॉन्फ़िगरेशन लेते हैं। विकल्पों के लिए [Docker मार्गदर्शिका](../DOCKER.hi.md) और [Helm इंस्टॉलेशन](../../README.hi.md#helm-installation-kubernetes-experimental) देखें।
