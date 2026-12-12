# Hive Mind Docker सहायता (languages: [en](DOCKER.md) • [zh](DOCKER.zh.md) • hi • [ru](DOCKER.ru.md))

यह दस्तावेज़ बताता है कि Docker containers में Hive Mind कैसे चलाएं।

अलग Docker कार्यों में Claude की `CLAUDE_CONFIG_DIR` सेटिंग होस्ट पर `projects/` और `sessions/` का स्रोत चुनती है; सामान्य स्रोत `~/.claude` है। केवल ये दो डायरेक्टरी कार्य के निजी `/home/box/.claude` में माउंट होती हैं; ऑपरेटर की सेटिंग माउंट नहीं होती। चुनी गई हिस्ट्री अनुपलब्ध होने पर सामान्य हिस्ट्री का उपयोग नहीं होता; तैयारी लिंक और असुरक्षित पथ अस्वीकार करती है। Router मोड को विक्रेता की हिस्ट्री नहीं मिलती। अलग क्रेडेंशियल डायरेक्टरी का चयन स्वतंत्र रहता है। पूरी हिस्ट्री और डिफ़ॉल्ट प्रमाणीकरण माइग्रेशन अभी अधूरे हैं। [अंग्रेज़ी विवरण](DOCKER.md#what-a---isolation-docker-task-receives-issue-2190) देखें।

## त्वरित शुरुआत

### विकल्प 1: Docker Hub से पूर्व-निर्मित Image का उपयोग करना (अनुशंसित)

डिप्लॉयमेंट और पैकेज या स्टैंडअलोन इंस्टॉलेशन के लिए [Hive Mind Manager](./deployment/hive-manager.hi.md) देखें। अपने ब्राउज़र में प्रदाता के निर्देश पूरे करें। CLI विकल्पों के लिए [मैन्युअल Docker और लॉगिन कमांड](./deployment/hive-manager-manual.hi.md) देखें।

```bash
hive-manager deploy --setup apply
hive-manager deploy auth github
hive-manager deploy auth claude
hive-manager deploy auth codex

hive-manager deploy --env-file ./telegram.env apply
hive-manager deploy logs --follow --tail 60
```

साधारण image में `hive-telegram-bot --isolation docker` चलाने के लिए होस्ट पर Docker शुरू करें और bot container में `-v /var/run/docker.sock:/var/run/docker.sock` जोड़ें। Bot चलाने वाले उपयोगकर्ता को socket तक पहुँच चाहिए। Container के अंदर उसी उपयोगकर्ता के रूप में `docker version` चलाएँ और पुष्टि करें कि आउटपुट में Server अनुभाग है। Nested daemon के लिए `konard/hive-mind-dind` image का डिफ़ॉल्ट entrypoint रखें और container command के रूप में `hive-telegram-bot --isolation docker` दें।

अलग किए गए कार्यों को Git पहचान भी चाहिए। मैन्युअल डिप्लॉयमेंट के लिए Docker होस्ट पर Git की एक अलग डायरेक्टरी बनाएँ और उसकी `config` फ़ाइल में `user.name` और `user.email` सेट करें। इमेज के `box` उपयोगकर्ता को डायरेक्टरी में लिखने की अनुमति दें। Bot container बनाते या दोबारा बनाते समय ये विकल्प इस्तेमाल करें।

```bash
--mount type=bind,source=/root/.hive-mind/git,target=/home/box/.config/git
--env GIT_CONFIG_GLOBAL=/home/box/.config/git/config
```

सहेजी हुई `gitconfig` फ़ाइल को उस डायरेक्टरी में कॉपी करें और दोबारा डिप्लॉय करते समय उसका इस्तेमाल करें। `hive-manager` भी इसी डायरेक्टरी संरचना का इस्तेमाल करता है। अगर लॉन्चर के पास पढ़ने योग्य `~/.gitconfig`, कोई कस्टम Git कॉन्फ़िग फ़ाइल, या ऐसी XDG Git डायरेक्टरी है जिसे Docker माउंट नहीं कर सकता, तो हर कार्य को एक निजी कॉपी मिलती है। उस कॉपी में किए गए बदलाव उसी कार्य तक सीमित रहते हैं। Bot के क्रेडेंशियल और टूल स्टोरेज को होस्ट के bind mounts या Docker volumes पर रखें ताकि daemon वही डेटा कार्य containers में माउंट कर सके।

### विकल्प 2: स्थानीय रूप से Build करना

```bash
# Production image build करें
docker build -t hive-mind:local .

# Image चलाएं
docker run -it hive-mind:local
```

Plain, DinD और Coolify Dockerfiles Box base (`HIVE_MIND_BOX_IMAGE`), Rust builder (`HIVE_MIND_RUST_BUILDER_IMAGE`), और Claude, Codex, Gemini, Qwen, OpenCode, Agent तथा start-command versions (`CLAUDE_CODE_VERSION`, `CODEX_CLI_VERSION`, `GEMINI_CLI_VERSION`, `QWEN_CODE_VERSION`, `OPENCODE_VERSION`, `AGENT_CLI_VERSION`, `START_COMMAND_VERSION`) के लिए `--build-arg` overrides स्वीकार करती हैं। Plain और Coolify builds `HIVE_MIND_DOCKER_CLI_IMAGE` भी स्वीकार करते हैं। Images `CODEX_CLI_VERSION` से pinned stock `@openai/codex` release चलाती हैं। Hive Mind का custom Codex adapter केवल `--build-arg HIVE_MIND_BUILD_CUSTOM_CODEX=true` देने पर build और install होता है ([issue #4248](./case-studies/issue-4248/README.md))। Gemini storage adapter अब भी अपनी native build recipe में तय exact upstream version को target करता है, इसलिए `GEMINI_CLI_VERSION` बदलने से पहले उस adapter को update और verify करें।

### विकल्प 3: Docker-in-Docker Image

जब agent को Hive Mind container के अंदर Docker commands, Docker Compose, या Testcontainers चलाने हों, तो `konard/hive-mind-dind:latest` उपयोग करें।

```bash
# Docker-in-Docker image pull करें
docker pull konard/hive-mind-dind:latest

# Default runtime: privileged container अंदर dockerd शुरू करता है
docker run --rm --privileged -it konard/hive-mind-dind:latest bash

# Container के अंदर nested Docker verify करें
docker info
docker run hello-world
```

यह image inner Docker daemon को default रूप से `DIND_STORAGE_DRIVER=fuse-overlayfs` पर चलाती है। यह एक **copy-on-write** driver है, इसलिए कई गीगाबाइट की Hive Mind images डिस्क पर लगभग अपने असली आकार जितनी ही जगह (एक बार) लेती हैं — जबकि `vfs` हर layer की पूरी copy बनाता है और on-disk footprint को image आकार के कई गुना तक बढ़ा देता है, जिससे डिस्क `failed to register layer: no space left on device` के साथ भर जाती है ([issue #1914](https://github.com/link-assistant/hive-mind/issues/1914))। `fuse-overlayfs` overlay-on-overlay भी काम करता है (वही compatibility जिसके लिए शुरू में `vfs` चुना गया था), image में `fuse-overlayfs` binary पहले से मौजूद है, और Hive Mind DinD container को `--privileged` के साथ launch करता है, इसलिए `/dev/fuse` उपलब्ध रहता है। Override विकल्प:

- `-e DIND_STORAGE_DRIVER=overlay2` — nested overlay mounts को support करने वाले hosts पर तेज़, लेकिन overlay-backed hosts पर fail हो सकता है;
- `-e DIND_STORAGE_DRIVER=vfs` — केवल अंतिम विकल्प (compatibility fallback); कई गुना ज़्यादा डिस्क लेता है और यही वह configuration है जिसने issue #1914 पैदा किया।

> **पुरानी `vfs` image पर container पहले से चल रहा है?** bot container के `docker run` में `-e DIND_STORAGE_DRIVER=fuse-overlayfs` जोड़ें और container को फिर से बनाएं — image rebuild की ज़रूरत नहीं।

Shared hosts पर, उपलब्ध हो तो Sysbox runtime को प्राथमिकता दें:

```bash
docker run --rm --runtime=sysbox-runc -it konard/hive-mind-dind:latest bash
```

DinD image `konard/hive-mind:latest` से अलग publish होती है, इसलिए जिन्हें nested Docker नहीं चाहिए वे existing lower-privilege image इस्तेमाल कर सकते हैं।

### विकल्प 4: Persistent Formal AI Service

सभी Hive Mind runtime images में pinned `formal-ai` wrapper शामिल है। अलग `Dockerfile.formal-ai` root `konard/hive-mind-dind` Telegram image को extend करता है और यह चलाता है:

```bash
formal-ai serve --agent-mode --host 0.0.0.0 --port 8080
```

Repository का Compose file पूरा topology देता है:

```bash
docker compose build
docker compose up -d formal-ai
docker compose run --rm hive-mind-solver \
  https://github.com/owner/repo/issues/123 --tool codex --model formal-ai
```

Service और उसका Docker network दोनों `link-assistant-formal-ai` नाम से configured हैं, और named `formal-ai-memory` volume restarts के बाद `/home/box/.formal-ai` को सुरक्षित रखता है। Solver को यह मिलता है:

```text
HIVE_MIND_FORMAL_AI_BASE_URL=http://link-assistant-formal-ai:8080
```

Hive Mind endpoint को हर `--isolation docker` task में forward करता है। Compose hostname `link-assistant-formal-ai` के लिए root container launch से ठीक पहले outer-network address resolve करके nested task को routable IP देता है। Custom external hostnames unchanged रहते हैं, जिससे DNS, virtual-host routing और HTTPS certificate verification सुरक्षित रहते हैं। Custom nested-Docker deployments में service और root container को shared routable network से जोड़ें। `start-command` 0.31.0 launch पर network चुन सकता है ([start#154](https://github.com/link-foundation/start/issues/154)), लेकिन `docker run --network` default bridge को _बदल_ देता है और task को GitHub से काट देता, इसलिए Hive Mind nested task containers को उनके बनने के बाद `docker network connect` से जोड़ता है (अगला section देखें); unusual network policies में फिर भी variable को nested task से routable address पर set करना पड़ सकता है।

Manual deployment:

```bash
docker network create link-assistant-formal-ai
docker volume create formal-ai-memory
docker build -f Dockerfile.formal-ai -t hive-mind-formal-ai:local .
docker run -d --privileged --restart unless-stopped \
  --name formal-ai --network link-assistant-formal-ai \
  --network-alias link-assistant-formal-ai \
  -v formal-ai-memory:/home/box/.formal-ai \
  hive-mind-formal-ai:local
docker run --rm --network link-assistant-formal-ai \
  -e HIVE_MIND_FORMAL_AI_BASE_URL=http://link-assistant-formal-ai:8080 \
  konard/hive-mind:latest \
  solve ISSUE_URL --tool agent --model formal-ai
```

#### On-demand Formal AI container (bot का default)

ऊपर वाली Compose service Formal AI को हमेशा चलाए रखती है। जो bot host कभी-कभार ही `--model formal-ai` संभालता है उसे इसकी ज़रूरत नहीं, इसलिए Hive Mind container स्वयं manage करता है: पहला Formal AI task उसे शुरू करता है और आख़िरी समाप्त होने वाला task उसे रोक देता है।

```text
task container ──docker network connect──▶ hive-mind-formal-ai (internal)
                                              └── hive-mind-formal-ai container
                                                    └── hive-mind-formal-ai-memory volume
```

- Container उसी नाम के internal network पर `hive-mind-formal-ai` के रूप में चलता है, alias `link-assistant-formal-ai` के साथ। `--internal` का अर्थ है कि network का कोई egress नहीं है, और कोई port publish नहीं होता, इसलिए model केवल जुड़े हुए task containers से पहुँच में है, और कहीं से नहीं।
- हर task अपने session id (जो उसका container name भी है) पर keyed एक lease रखता है। हर reconcile पर leases Docker से दोबारा निकाले जाते हैं, इसलिए crash हुआ task container को हमेशा के लिए नहीं रोक सकता, और अभी बन रहा task एक घंटे की launch window तक अपना lease रखता है।
- Task containers उसी gate के भीतर `docker network connect` से जोड़े जाते हैं जो container शुरू करता है, और उन्हें `HIVE_MIND_FORMAL_AI_BASE_URL` के रूप में container का address मिलता है (DNS alias नहीं)।
- यदि container शुरू नहीं हो पाता या attach विफल होता है, तो task रोक दिया जाता है — किसी दूसरे model पर आगे नहीं बढ़ता ([issue #2146](https://github.com/link-assistant/hive-mind/issues/2146))।
- Memory `hive-mind-formal-ai-memory` volume में रहती है, जो कभी नहीं हटाई जाती — न container रुकने पर, न image बदलने पर।
- हर start से पहले `box` (1001:1001) के रूप में चलने वाला एक one-off container जाँचता है कि वह memory volume में लिख सकता है या नहीं। केवल न लिख पाने पर volume को (root के रूप में) `chown -R` करके `box` को लौटाया जाता है, और bot log में `[formal-ai] memory volume was owned by <uid:gid>; fixed` लिखा जाता है। स्वस्थ volume पर chown नहीं चलाया जाता ([issue #3583](https://github.com/link-assistant/hive-mind/issues/3583))।
- `/health` के जवाब देने के बाद sidecar के stdout की पहली lines पढ़ी जाती हैं। `logging_failure` record bot log में और उस sidecar से served हर task के solve log में warning बन जाता है।
- Sidecar container हटाने से पहले `docker logs --timestamps` को bot log directory (`HIVE_MIND_LOG_DIR`, default `~/.hive-mind/logs`) में `formal-ai-sidecar-<start time>.log` के रूप में सहेजा जाता है। नवीनतम `HIVE_MIND_FORMAL_AI_SIDECAR_LOG_KEEP` files रखी जाती हैं (default 50; `0` बंद करता है)।

जब तक कोई lease नहीं होता, image `HIVE_MIND_FORMAL_AI_UPDATE_TAG` को pull करके digests की तुलना करते हुए refresh होता है। नया digest केवल Formal AI के persisted-memory upgrade contract ([formal-ai#982](https://github.com/link-assistant/formal-ai/issues/982)) से अपनाया जाता है: `memory upgrade-status` preflight, byte-exact backup और receipt के साथ `memory migrate`, फिर नए image का boot जिसका `/health` memory को compatible बताए। Migration के बाद कोई भी विफलता receipt में दर्ज backup restore करती है और पिछला image बनाए रखती है। Installed agentic CLIs और operational utilities (`claude-profiles`, `gh-setup-git-identity`, `gh-pull-all`, `gh-load-issue`, `gh-load-pull-request`, `gh-upload-log`) इसी idle condition पर refresh होते हैं। दोनों के environment variables [Configuration](CONFIGURATION.hi.md) में हैं।

#### Host-image passthrough (मल्टी-GB images फिर से download होने से बचाएं)

जब bot release DinD image के अंदर `--isolation docker` के साथ चलता है, तो हर task एक _nested_
`docker run konard/hive-mind-dind:<release-tag> …` के रूप में launch होता है। Release images
published `HIVE_MIND_VERSION` से `HIVE_MIND_DOCKER_ISOLATION_IMAGE_TAG` bake करती हैं, इसलिए
`konard/hive-mind-dind:latest` से started parent container भी child containers के लिए वही
immutable release tag उपयोग करता है। वह nested `docker run` **inner** dockerd से बात करता है,
जिसका image store शुरू में **खाली** होता है (deploy `docker commit` से पहले `/var/lib/docker`
को wipe कर देता है)। इसलिए Docker `Unable to find image '…' locally` report करता है और एक
नई copy pull करता है — और Hive Mind images कई gigabytes की होती हैं, इसलिए पहला isolated task
एक ऐसी image को re-download करने में बहुत समय लगा सकता है (या disk खत्म कर सकता है) जो
**host के पास पहले से मौजूद** है। देखें
[issue #1914](https://github.com/link-assistant/hive-mind/issues/1914) और
[#1879](https://github.com/link-assistant/hive-mind/issues/1879)।

Base image (`ghcr.io/link-foundation/box-dind`) inner daemon को host से अपने आप seed कर सकती है —
**host-image passthrough** — लेकिन केवल तभी जब host का Docker socket container में
bind-mount किया गया हो। **socket mount के बिना, passthrough एक silent no-op है** और
inner daemon खाली रहता है। इसे mount करें और allowlist set करें:

```bash
docker run -dit --privileged --name hive-mind --restart unless-stopped \
  # ... आपके सामान्य credential mounts ...
  -v /var/run/docker.sock:/var/run/host-docker.sock:ro \
  -e DIND_HOST_PASSTHROUGH_IMAGES="konard/hive-mind konard/hive-mind-dind" \
  konard/hive-mind-dind:latest bash -l -c 'bash /home/box/start-bot.sh'
```

Passthrough इन environment variables से नियंत्रित होता है (`box-dind` द्वारा honor किए जाते हैं):

| Variable                           | Default                     | उद्देश्य                                                                              |
| ---------------------------------- | --------------------------- | ---------------------------------------------------------------------------------- |
| `DIND_HOST_PASSTHROUGH`            | `public`                    | `off`, `public` (केवल public-registry digest वाली images copy करें), या `all`।        |
| `DIND_HOST_DOCKER_SOCK`            | `/var/run/host-docker.sock` | container के अंदर host socket कहाँ mount है। Hive Mind भी यही variable पढ़ता है।         |
| `DIND_HOST_PASSTHROUGH_IMAGES`     | _(खाली = कोई भी)_           | space-separated image-name allowlist, जैसे `konard/hive-mind konard/hive-mind-dind`। |
| `DIND_HOST_PASSTHROUGH_REGISTRIES` | _(खाली)_                    | `public` mode के लिए optional registry allowlist।                                   |

default `public` mode में, केवल वे images copy होती हैं जिनमें public registry का digest होता है,
इसलिए host copy एक pulled/pushed image होनी चाहिए (केवल local `docker build` से बनी, बिना
`RepoDigest` वाली image skip हो जाएगी — पहले उसे push करें या `all` उपयोग करें)।

release deployments में final bot container start होने से पहले host पर exact child tag भी
मौजूद होना चाहिए। केवल `:latest` pull करना अब काफी नहीं है, क्योंकि release image
`HIVE_MIND_DOCKER_ISOLATION_IMAGE_TAG` pin करती है:

```bash
TAG="$(docker image inspect konard/hive-mind-dind:latest \
  --format '{{range .Config.Env}}{{println .}}{{end}}' \
  | sed -n 's/^HIVE_MIND_DOCKER_ISOLATION_IMAGE_TAG=//p' \
  | tail -1)"
docker pull "konard/hive-mind-dind:${TAG:-latest}"
```

`--docker-socket` के साथ `--variant dind` के लिए `hive-manager deploy` यह अपने-आप करता है:
जब release tag वही image हो जो deployment की है, तो वह tasks को उस tag पर pin करता है,
`prepare`/`apply` के दौरान उसे pull करता है, और पूरा reference
`HIVE_MIND_DOCKER_ISOLATION_IMAGE` तथा `DIND_HOST_PASSTHROUGH_IMAGES` allowlist दोनों के
रूप में देता है। देखें [hive-manager](./deployment/hive-manager.hi.md) और
[issue #4144](https://github.com/link-assistant/hive-mind/issues/4144)।

**Startup preflight.** जब `--isolation docker` enabled होता है, bot startup पर inner daemon को
probe करके result log करता है, ताकि misconfiguration task के बीच में surprise pull बनने के बजाय
तुरंत सामने आ जाए:

- ✅ image पहले से मौजूद → isolated tasks उसे reuse करते हैं (कोई pull नहीं);
- ⚠️ socket mount **नहीं** है → यह आपको socket mount + allowlist जोड़ने को कहता है;
- ⚠️ socket mounted है पर image अब भी absent → यह आपको passthrough mode/allowlist/digest जाँचने को कहता है;
- ⚠️ inner daemon `vfs` storage driver पर है → यह आपको `fuse-overlayfs` पर switch करने को कहता है (issue #1914 की disk-amplification root cause);
- ⚠️ Docker data root पर कम free space और image अब भी absent → यह चेतावनी देता है कि आने वाला pull डिस्क खत्म कर सकता है।

underlying `docker image inspect` traces के लिए bot को `--verbose` (या `TELEGRAM_BOT_VERBOSE=true`) के साथ चलाएं।

**Task container retention.** जब Docker-isolated task terminal state पर पहुँचता है, Hive Mind
successful run के बाद task container हटाता है ताकि उसका writable layer reclaim हो जाए, जबकि
host-side start-command log उपलब्ध रहता है। Failed runs debug के लिए default रूप से रखे जाते हैं,
और Telegram completion message inspect और cleanup commands शामिल करता है। Policy override करने के लिए
`HIVE_MIND_KEEP_TASK_CONTAINER=always|on-failure|never` उपयोग करें (default: `on-failure`)।

#### Docker task resource limits

Telegram से शुरू किए गए Docker tasks की memory limit default रूप से host RAM का 25% है।
CPU और disk limits वैकल्पिक हैं; आवश्यकता के अनुसार memory limit बदलें:

```bash
hive-telegram-bot --isolation docker \
  --container-cpu 50% \
  --container-memory 2GiB \
  --container-disk 20GB
```

इसके समकक्ष environment variables `TELEGRAM_CONTAINER_CPU`, `TELEGRAM_CONTAINER_MEMORY`, और
`TELEGRAM_CONTAINER_DISK` हैं। CPU value एक fixed core count, जैसे `1.5`, या host के logical CPUs
का percentage हो सकती है। Memory और disk decimal units (`MB`, `GB`, `TB`), binary units (`MiB`,
`GiB`, `TiB`), या percentages स्वीकार करते हैं। Memory percentage कुल host RAM का उपयोग करता है;
disk percentage task launch के समय filesystem की available space का उपयोग करता है।

कोई limit अनुमानित नहीं की जाती: setting छोड़ने पर मौजूदा unlimited behavior बना रहता है। Task command
चलने से पहले, task को start gate के पीछे रोके रखते हुए Docker CPU और RAM limits लागू करता है। Docker
storage quotas सभी storage drivers पर portable नहीं हैं, इसलिए Hive Mind हर session-monitor tick पर
(default रूप से 30 seconds) container के writable layer के विरुद्ध disk setting लागू करता है। Usage limit
से अधिक होने पर container रोक दिया जाता है और completion message measured usage और configured limit बताता
है। Docker daemon में संबंधित CPU और memory cgroup controllers delegated होने चाहिए; यदि Docker requested
kernel limit लागू नहीं कर सकता, तो Hive Mind start gate बंद रखता है, जहाँ संभव हो container हटाता या रोकता
है, और task को बिना limit के चुपचाप चलाने के बजाय launch failure report करता है।

**CPU penalty (issue #2801).** जो Docker task लंबे समय तक अपने सभी CPUs व्यस्त रखता है, उसे limit किया जाता है, और load कम होने पर limit हटा दी जाती है। `--isolation docker` के लिए यह default रूप से चालू है। "सभी CPUs" का अर्थ है Docker host के CPUs (`docker info` NCPU, हर 5 मिनट पर दोबारा पढ़ा जाता है), या `--container-cpu` limit, अगर वह कम हो।

1. अगर task 15 मिनट तक औसतन इन CPUs का कम से कम 95% उपयोग करता है, तो session monitor `docker update --cpus 2` चलाता है।
2. जब task 15 मिनट तक औसतन cap के 65% से नीचे रहता है (2-CPU cap के लिए 1.3 cores, यानी कुल क्षमता का 32.5% + 32.5%), तो cap हटा दिया जाता है। इसकी जगह `--container-cpu` या host CPU count वापस लागू होता है।
3. इसके बाद निगरानी फिर से शुरू होती है। सभी CPUs पर फिर 15 मिनट चलने पर task फिर limit हो जाता है।

Options: `--container-cpu-penalty-cpus` (2), `--container-cpu-penalty-trigger` (95%), `--container-cpu-penalty-trigger-window` (15m), `--container-cpu-penalty-release` (65%), `--container-cpu-penalty-release-window` (15m)। Environment variables: `TELEGRAM_CONTAINER_CPU_PENALTY_*`। बंद करने के लिए: `--no-container-cpu-penalty`। Penalty state bot restart के बाद भी बनी रहती है। जिस task पर limit लगी थी, उसके completion message में `🐢 CPU penalty` section दिखता है।

**Manual fallback.** पहले से चल रहे container को तुरंत seed करने के लिए (या जब आप deployment नहीं बदल
सकते), host image को inner daemon में copy करें:

```bash
IMAGE="$(docker exec hive-mind printenv HIVE_MIND_DOCKER_ISOLATION_IMAGE || true)"
TAG="$(docker exec hive-mind printenv HIVE_MIND_DOCKER_ISOLATION_IMAGE_TAG || true)"
node scripts/preload-dind-isolation-image.mjs \
  --container hive-mind --image "${IMAGE:-konard/hive-mind-dind:${TAG:-latest}}"
```

यह `docker save … | docker exec -i <container> docker load` stream करता है ताकि tarball कभी disk पर
न लिखा जाए, और अगर inner daemon के पास image पहले से है तो यह no-op है। image मौजूद होने के बाद,
start-command का native Docker backend उसे अपने आप reuse करता है (Docker की default "missing" pull
policy — यह केवल तभी pull करता है जब image absent हो, इसलिए कोई re-download नहीं होता)।

### विकल्प 4: Development Mode (Gitpod-style)

Development उद्देश्यों के लिए, legacy `Dockerfile` एक Gitpod-compatible वातावरण प्रदान करता है:

```bash
# Development image build करें
docker build -t hive-mind-dev .

# Credential mounts के साथ चलाएं
docker run --rm -it \
    -v ~/.config/gh:/home/box/.persisted-configs/gh:ro \
    -v ~/.local/share/claude-profiles:/home/box/.persisted-configs/claude:ro \
    -v ~/.config/claude-code:/home/box/.persisted-configs/claude-code:ro \
    -v "$(pwd)/output:/home/box/output" \
    hive-mind-dev
```

## Authentication

साइन इन करने से पहले इंस्टेंस शुरू करें। हर कमांड उस इंस्टेंस की स्थायी स्टेट का उपयोग करती है। दिखाया गया URL अपने ब्राउज़र में खोलें। Claude का प्राधिकरण कोड कमांड में पेस्ट करें और अन्य प्रदाताओं के दिखाए गए कोड ब्राउज़र में दर्ज करें।

```bash
hive-manager deploy auth github
hive-manager deploy auth claude
hive-manager deploy auth codex
```

SSH, प्रोफ़ाइल या मैनेजर के बिना लॉगिन के लिए [साइन-इन गाइड](./deployment/hive-manager.hi.md#headless-sign-in) और [मैनुअल कमांड](./deployment/hive-manager-manual.hi.md#sign-in-on-the-host-or-in-the-container) देखें।

## राउटर आइसोलेशन (प्रयोगात्मक)

क्रेडेंशियल को कंटेनर में mount करने का अर्थ है भीतर बैठे एजेंट को क्रेडेंशियल स्वयं सौंप देना। `--use-router` इसका विकल्प है: सदस्यता एक आंतरिक Docker नेटवर्क पर मौजूद इकलौते `hive-mind-router` sidecar में ही रहती है, और हर कार्य कंटेनर को केवल अपने लिए जारी अल्पकालिक टोकन तथा अपना request लॉग मिलता है।

```bash
solve https://github.com/owner/repo/issues/42 --isolation docker --use-router
```

विकल्प के बिना कुछ नहीं बदलता। डिज़ाइन, कॉन्फ़िगरेशन और प्रयोगात्मक स्थिति की सीमाओं के लिए [राउटर आइसोलेशन](./ROUTER.hi.md) देखें, और उससे बनने वाले ऑडिट रिकॉर्ड को पढ़ने के लिए [लॉग एकत्र करना](./COLLECTING-LOGS.hi.md)।

## Docker में Playwright MCP State

Image build अब Claude और Codex दोनों के लिए Playwright MCP register करता है:

- `claude mcp add playwright -s user -- ...`
- `codex mcp add playwright -- ...`

CI workflow Docker image भी build करता है और verify करता है कि:

- `playwright --version` CLI fallback के रूप में काम करता है;
- `npx --no-install @playwright/mcp --help` MCP package को reinstall किए बिना काम करता है;
- `claude mcp list` Playwright server को connected/enabled दिखाता है, pending या unavailable नहीं;
- `codex mcp list` Playwright server को connected/enabled दिखाता है, pending या unavailable नहीं।

यदि running container में `codex mcp list` अभी भी `No MCP servers configured yet` दिखाता है, तो सबसे संभावित root cause host से mounted `/home/box/.codex` directory है। इस image में `HOME=/home/box` है, इसलिए `/home/box/.codex` mount करने से image-baked Codex config replace हो जाता है, जिसमें preconfigured MCP entries भी शामिल हैं।

इसका अर्थ है:

- published image सही हो सकती है;
- runtime container फिर भी Codex को unconfigured दिखा सकता है;
- अंतर persisted host state के container defaults को override करने से आता है।

इसे जल्दी confirm करने के लिए इन दो cases की तुलना करें:

```bash
# Host-mounted Codex state के बिना fresh container
docker run --rm -it konard/hive-mind:latest bash -lc 'codex mcp list'

# Host से persisted Codex state के साथ container
docker run --rm -it \
  -v /root/.hive-mind/codex:/home/box/.codex \
  konard/hive-mind:latest \
  bash -lc 'codex mcp list'
```

यदि पहला command `playwright` दिखाता है और दूसरा नहीं, तो host-mounted Codex directory mismatch का source है।

## पूर्वापेक्षाएं

1. **Docker:** Docker Desktop या Docker Engine (version 20.10 या उच्चतर) install करें
2. **Internet Connection:** Images pull करने और authentication के लिए आवश्यक

## डायरेक्टरी संरचना

```
.
├── Dockerfile                    # ghcr.io/link-foundation/box पर आधारित प्रोडक्शन इमेज
├── Dockerfile.dind               # ghcr.io/link-foundation/box-dind पर आधारित Docker-in-Docker इमेज
├── experiments/
│   └── solve-dockerize/
│       └── Dockerfile            # Legacy Gitpod-compatible image (archived)
├── scripts/
│   └── verify-docker-image.sh    # Docker इमेज की जाँच करने वाली स्क्रिप्ट
└── docs/
    └── DOCKER.hi.md              # यह फ़ाइल
```

## उन्नत उपयोग

### Persistent Storage के साथ चलाना

Container restarts के बीच authentication और काम को बनाए रखने के लिए generic `/home/box` volume के बजाय हर tool की असली directories mount करें। हमारी Docker images में `HOME=/home/box` है, इसलिए Codex अपनी configuration और rollouts `/home/box/.codex` में, और shared credential, SQLite तथा audit state `/home/box/.hive-mind` में रखता है ([issue #4248](./case-studies/issue-4248/README.md))। दोनों directories को साथ में persist करें।

```bash
# Host directories used by the current local Docker workflow
mkdir -p /root/.hive-mind/claude /root/.hive-mind/codex /root/.hive-mind/state /root/.hive-mind/agents/skills /root/.hive-mind/gh
touch -a /root/.hive-mind/claude.json

# Run with persistent mounts
docker run -dit --user box --name hive-mind --restart unless-stopped \
  -v /root/.hive-mind/claude:/home/box/.claude \
  -v /root/.hive-mind/codex:/home/box/.codex \
  -v /root/.hive-mind/state:/home/box/.hive-mind \
  -v /root/.hive-mind/agents:/home/box/.agents \
  -v /root/.hive-mind/claude.json:/home/box/.claude.json \
  -v /root/.hive-mind/gh:/home/box/.config/gh \
  konard/hive-mind:latest bash -l -c 'bash /home/box/start-bot.sh'

# Fix ownership after the container starts
BOX_UID=$(docker exec hive-mind id -u box)
chown -R $BOX_UID:$BOX_UID /root/.hive-mind/claude /root/.hive-mind/codex /root/.hive-mind/state /root/.hive-mind/agents /root/.hive-mind/gh
chown $BOX_UID:$BOX_UID /root/.hive-mind/claude.json
```

Mount की गई दोनों Codex directories वे files रखती हैं जिन पर हम निर्भर हैं:

- `/home/box/.hive-mind/codex-auth/auth.json` (shared credential; `/home/box/.codex/auth.json` इसका link है, इसलिए केवल `/home/box/.codex` persist करने पर container दोबारा बनाने पर login खो जाता है)
- `/home/box/.hive-mind/codex-sqlite/` (`CODEX_SQLITE_HOME`, जिसे root process, tasks और Router sidecar साझा करते हैं)
- `/home/box/.hive-mind/codex-audit/<session>/` (हर task का audit output)
- `/home/box/.codex/config.toml`
- `/home/box/.codex/sessions/`, `archived_sessions/`, `thread-writer-locks/` और `rollout-migrations/`
- `/home/box/.codex/hive-mind/repositories/<owner>/<repo>/` (repository-scoped capability working state, जो हर task से पहले फिर बनती है)

Optional `/home/box/.agents` long-running container के अपने user-level Agent Skills रखता है। `--isolation docker` tasks को ये directories पूरी तरह **नहीं** मिलतीं: [issue #2190](https://github.com/link-assistant/hive-mind/issues/2190) से task container में केवल credentials और चुनी गई session directories mount होती हैं। Claude के लिए credential file `~/.claude/.credentials.json` और `~/.claude/projects`, `~/.claude/sessions`; Codex के लिए `~/.hive-mind/codex-auth/`, `~/.hive-mind/codex-sqlite/`, `~/.hive-mind/codex-audit/<session>/` और `~/.codex/{sessions,archived_sessions,thread-writer-locks,rollout-migrations}/` directories। Plugins, marketplace, skills, MCP servers और settings image से आते हैं और container के साथ ही समाप्त हो जाते हैं। Hive Mind `codex exec` से पहले issue, सभी comments और repository instruction files पढ़ता है, स्पष्ट plugin/Agent Skill requirements resolve करता है और चुने गए provider को `.codex/hive-mind/repositories/<owner>/<repo>` में install करता है। हर task इस scope को खाली plugin/skill state से फिर बनाता है, remote plugin sync बंद करता है और host cache या global skills copy नहीं करता। Target repository में कोई skill file deploy या commit नहीं होती।

**Shared Codex credential directory.** Codex किसी file के बजाय पूरी `~/.hive-mind/codex-auth` directory mount करता है, इसलिए किसी भी task, root process या Router sidecar द्वारा किया गया atomic credential replacement सभी को दिखता है; writers stock `auth.lock` और `auth.json.lock` locks लेते हैं ([issue #4248](./case-studies/issue-4248/README.md))। Claude अब भी file bind mount इस्तेमाल करता है, जो host पर atomic replacement के बाद पुराने inode को रखता है; [issue #3785 case study](./case-studies/issue-3785/README.md) में यह सीमा दर्ज है।

Root Telegram bot और हर `solve`/`hive` start, tool connection checks से पहले ज्ञात global Claude/Codex configuration surfaces का audit करते हैं। Repair default रूप से चालू है। `--no-agent-config-auto-repair` या `HIVE_MIND_AGENT_CONFIG_AUTO_REPAIR=0` केवल repair बंद करते हैं; बाकी findings या repair failures execution रोकते हैं। Dry-run और command-preparation inspection state repair नहीं करते। इंस्टॉल किए गए Codex stock files को निजी, credential-free directory में उसी CLI से बनाए गए catalog से मिलाया जाता है। बदला, अधूरा या linked stock launch रोकता है। Hive Mind का native storage adapter स्पष्ट रूप से चुनने वाले Gemini tasks अलग से सत्यापित adapter version इस्तेमाल करते हैं। Custom Codex adapter केवल `HIVE_MIND_BUILD_CUSTOM_CODEX=true` के साथ build की गई images में होता है। सामान्य tasks upstream CLIs इस्तेमाल करते हैं, जो स्वतंत्र रूप से update होते हैं।

Images रिलीज़ बिल्ड के समय उपलब्ध स्थिर agentic CLI versions इंस्टॉल करती हैं और Hive Mind के CLI updates डिफ़ॉल्ट रूप से चालू रहते हैं। किसी image release की versions रखने के लिए `HIVE_MIND_AGENTIC_CLI_AUTO_UPDATE=0` सेट करें। चुने हुए CLIs के लिए `HIVE_MIND_AGENTIC_CLI_UPDATE_EXCLUDE` इस्तेमाल करें। एक task में launch के समय update छोड़ने के लिए `--no-tool-update` दें। नए task image के साथ bot फिर से बनाने के लिए `hive-manager deploy update` चलाएँ। [बिल्ड और डिप्लॉयमेंट के निर्देश](./DOCKER.md#updating-task-images-and-their-clis) देखें।

TOML सुधार असंबंधित सेटिंग मान सुरक्षित रखता है, फ़ॉर्मैट सामान्य करता है और टिप्पणियाँ हटाता है। साफ़ कॉन्फ़िगरेशन अपरिवर्तित रहती है।

ऑडिट ज्ञात वैश्विक निर्देश फ़ाइलों, नियमों, पुराने प्रॉम्प्ट और हुक मैनिफ़ेस्ट को भी अस्वीकार करता है। निर्देश फ़ाइलों और हुक मैनिफ़ेस्ट को स्पष्ट रूप से हटाना या क्वारंटीन करना आवश्यक है; इनलाइन वैश्विक हुक/निर्देश और अनधिकृत Codex प्रोफ़ाइल/एजेंट पंजीकरण अपने आप सुधारे जा सकते हैं। साफ़ प्रोफ़ाइल तथा मॉडल, अनुमति और समानांतरता की अन्य सेटिंग सुरक्षित रहती हैं।

Catalog में provider न होने पर preflight AI harness शुरू होने से पहले exact capability बताता है। Marketplace inspect या refresh करने के लिए parent container में `codex plugin list --available --json` चलाएं। Preflight हर task के लिए `codex debug prompt-input` से पूरा model-visible catalog जांचता है, भले कोई optional capability घोषित न हो। केवल scoped core skills, स्पष्ट repository skills और चुने गए scoped plugin skills स्वीकार होते हैं; unexpected skill, untrusted path या supported CLI पर unavailable/unparseable probe execution रोक देता है। Verbose log accepted name, provider, version और normalized path दिखाता है।

यदि persisted `/home/box/.codex/config.toml` किसी पुराने image से आया है, तो उसमें newer images द्वारा जोड़ी गई Playwright MCP registration नहीं हो सकती। Container start होने के बाद फिर से चलाएं:

```bash
codex mcp add playwright -- npx -y @playwright/mcp@latest --isolated --headless --no-sandbox --timeout-action=600000 --viewport-size 1920x1080
```

जब `codex mcp list` में Playwright row नहीं होती और `@playwright/mcp` installed होता है, तब Hive Mind runtime पर भी यह default registration repair try करता है। यह existing pending, disabled, या customized Playwright row को overwrite नहीं करता; उन states के लिए MCP startup path को सीधे debug करना होगा।

### Detached Mode में चलाना

```bash
# Start a detached container with persistent auth mounts
docker run -dit --user box --name hive-worker --restart unless-stopped \
  -v /root/.hive-mind/claude:/home/box/.claude \
  -v /root/.hive-mind/codex:/home/box/.codex \
  -v /root/.hive-mind/state:/home/box/.hive-mind \
  -v /root/.hive-mind/claude.json:/home/box/.claude.json \
  -v /root/.hive-mind/gh:/home/box/.config/gh \
  konard/hive-mind:latest bash -l -c 'bash /home/box/start-bot.sh'

# Execute commands in the running container
docker exec -it hive-worker bash

# Inside the container, run your commands
codex exec --model gpt-5.4-mini "hi"
solve https://github.com/owner/repo/issues/123
```

### Docker Compose के साथ उपयोग करना

एक `docker-compose.yml` बनाएं:

```yaml
version: '3.8'
services:
  hive-mind:
    image: konard/hive-mind:latest
    volumes:
      - box-home:/home/box
    stdin_open: true
    tty: true

volumes:
  box-home:
```

फिर चलाएं:

```bash
docker-compose run --rm hive-mind
```

## समस्या निवारण

### साइन-इन की समस्याएं

चुने गए इंस्टेंस की साइन-इन स्थिति जाँचें और ज़रूरत होने पर संबंधित साइन-इन कमांड फिर से चलाएँ।

```bash
hive-manager deploy auth github status
hive-manager deploy auth claude status
hive-manager deploy auth codex status
```

### Docker समस्याएं

```bash
# Host पर Docker स्थिति जांचें
docker info

# नवीनतम image pull करें
docker pull konard/hive-mind:latest

# Source से rebuild करें
docker build -t hive-mind:local .
```

### Build समस्याएं

यदि आपको image को स्थानीय रूप से build करने में समस्याएं आती हैं:

1. सुनिश्चित करें कि आपके पास पर्याप्त disk space है (कम से कम 20GB free)
2. अपना internet connection जांचें
3. अधिक verbose output के साथ build करने का प्रयास करें:
   ```bash
   docker build -t hive-mind:local --progress=plain .
   ```

## Docker Hub Publishing के लिए CI/CD कॉन्फ़िगरेशन

यदि आप एक fork बनाए रख रहे हैं या अपने खुद के Docker Hub account पर publish करना चाहते हैं, तो GitHub Actions को कॉन्फ़िगर करने के लिए इन चरणों का पालन करें:

### चरण 1: Docker Hub Account बनाएं

1. [hub.docker.com](https://hub.docker.com) पर जाएं
2. अपने account में sign up करें या log in करें
3. अपना Docker Hub username नोट करें (जैसे, `konard`)

### चरण 2: Docker Hub Access Token Generate करें

1. [hub.docker.com](https://hub.docker.com) पर log in करें
2. ऊपर-दाएं कोने में अपने username पर click करें
3. **Account Settings** → **Security** चुनें
4. **New Access Token** पर click करें
5. एक विवरण दर्ज करें (जैसे, "GitHub Actions - Hive Mind")
6. permissions को **Read, Write, Delete** पर सेट करें (publishing के लिए आवश्यक)
7. **Generate** पर click करें
8. **महत्वपूर्ण:** Token तुरंत copy करें - आप इसे दोबारा नहीं देख पाएंगे!
   - उदाहरण format: `dckr_pat_1a2b3c4d5e6f7g8h9i0j1k2l3m4n5o6p`

### चरण 3: GitHub Repository में Secrets जोड़ें

1. अपनी GitHub repository पर जाएं (जैसे, `https://github.com/konard/hive-mind`)
2. **Settings** → **Secrets and variables** → **Actions** पर click करें
3. **New repository secret** पर click करें
4. निम्नलिखित दो secrets जोड़ें:

   **Secret 1: DOCKERHUB_USERNAME**
   - Name: `DOCKERHUB_USERNAME`
   - Value: आपका Docker Hub username (जैसे, `konard`)
   - **Add secret** पर click करें

   **Secret 2: DOCKERHUB_TOKEN**
   - Name: `DOCKERHUB_TOKEN`
   - Value: चरण 2 में generated access token
   - **Add secret** पर click करें

### चरण 4: Docker Image Name अपडेट करें

यदि fork का उपयोग कर रहे हैं, तो `.github/workflows/docker-publish.yml` में image name अपडेट करें:

```yaml
env:
  REGISTRY: docker.io
  IMAGE_NAME: YOUR_DOCKERHUB_USERNAME/hive-mind # इसे अपने username में बदलें
```

### चरण 5: कॉन्फ़िगरेशन सत्यापित करें

1. `main` branch में changes push करें
2. अपनी GitHub repository में **Actions** tab पर जाएं
3. "Docker Build and Publish" workflow ढूंढें
4. जांचें कि यह सफलतापूर्वक पूर्ण होता है
5. सत्यापित करें कि image [hub.docker.com/r/YOUR_USERNAME/hive-mind](https://hub.docker.com/r/konard/hive-mind) पर दिखाई देती है

### यह कैसे काम करता है

- **Pull Requests पर:** Workflow publish किए बिना Docker image build का परीक्षण करता है
- **Main Branch पर:** Workflow `latest` tag के साथ Docker Hub पर build और publish करता है
- **Version Tags पर:** Workflow semantic version tags के साथ publish करता है (जैसे, `v0.37.0`, `0.37`, `0`)

### CI/CD समस्या निवारण

**Authentication error के साथ Build fail:**

- सत्यापित करें कि `DOCKERHUB_USERNAME` बिल्कुल आपके Docker Hub username से मेल खाता है
- `DOCKERHUB_TOKEN` को regenerate करें और secret अपडेट करें

**Image publish हुई लेकिन pull नहीं हो सकती:**

- सुनिश्चित करें कि Docker Hub पर repository public है (या आप authenticated हैं)
- [hub.docker.com](https://hub.docker.com) → Your repositories → hive-mind → Settings → Make Public जांचें

**Build सफल हुई लेकिन image दिखाई नहीं देती:**

- जांचें कि आप `main` branch में push कर रहे हैं (pull requests केवल परीक्षण करते हैं, publish नहीं करते)
- Actions tab में सत्यापित करें कि workflow चला
- Docker Hub rate limits की जांच करें कि वे पार नहीं हुए हैं

## सुरक्षा नोट्स

- प्रत्येक container अपनी खुद की अलग-थलग authentication बनाए रखता है
- Containers के बीच कोई credentials साझा नहीं किए जाते
- Docker image में कोई credentials संग्रहीत नहीं हैं
- Authentication container शुरू होने के बाद container के अंदर होती है
- प्रत्येक GitHub/Claude account का अपना container instance हो सकता है
- Docker Hub access tokens केवल GitHub Secrets के रूप में संग्रहीत किए जाने चाहिए, कभी भी repository में commit नहीं किए जाने चाहिए
