# Ubuntu 24.04 Server पर Installation (अप्रचलित) (languages: [en](UBUNTU-SERVER.md) • [zh](UBUNTU-SERVER.zh.md) • hi • [ru](UBUNTU-SERVER.ru.md))

> ⚠️ **अप्रचलित:** यह installation विधि अब अनुशंसित नहीं है।
>
> **हम अब developer machines और servers दोनों पर सभी installations के लिए Docker का उपयोग करने की सलाह देते हैं।**
> Docker बेहतर अलगाव, आसान प्रबंधन, और सुसंगत वातावरण प्रदान करता है।
>
> कृपया इसके बजाय [Docker installation विधि](../README.hi.md#using-docker) का उपयोग करें।
> Kubernetes deployments के लिए, [Helm installation](../README.hi.md#helm-installation-kubernetes) देखें।
> विस्तृत Docker उपयोग के लिए, [docs/DOCKER.hi.md](./DOCKER.hi.md) देखें।

---

निम्नलिखित निर्देश Ubuntu 24.04 server पर legacy bare-metal installation का वर्णन करते हैं। यह दृष्टिकोण केवल संदर्भ के लिए रखा गया है।

> **नोट:** Issue #1639 के अनुसार, `ubuntu-24-server-install.sh` script को repository से हटा दिया गया है।
> Docker image अब base image के रूप में `ghcr.io/link-foundation/box` (एक विशिष्ट संस्करण पर pinned) का उपयोग करता है, जो सभी development tools प्रदान करता है।
> ऐतिहासिक संदर्भ के लिए, Ubuntu 24.04 पर पूरी Hive Mind toolchain install करने वाली script का अंतिम संस्करण यहां संरक्षित है:
> https://github.com/link-assistant/hive-mind/blob/4f027b32/scripts/ubuntu-24-server-install.sh
>
> `ghcr.io/link-foundation/box` image एक universal base image है और इसमें Hive Mind-specific tools शामिल नहीं हैं, इसलिए यह legacy Hive Mind script bare-metal installation path के लिए एकमात्र शेष स्रोत के रूप में रखी गई है।

## चरण

1. ताज़े Ubuntu 24.04 के साथ VPS/VDS server reset/install करें
2. `root` user में Login करें।
3. संग्रहीत Hive Mind bare-metal इंस्टॉलर चलाएँ

   ```bash
   curl -fsSL -o- https://raw.githubusercontent.com/link-assistant/hive-mind/4f027b32/scripts/ubuntu-24-server-install.sh | bash
   ```

   **नोट:** Installation स्वचालित रूप से `gh auth login` नहीं चलाता। यह Docker builds को timeouts के बिना support करने के लिए जानबूझकर किया गया है। Authentication अगले चरणों में की जाती है।

4. `box` user में Login करें

   ```bash
   su - box
   ```

5. Hive Mind चलाने वाले उपयोगकर्ता से साइन इन करें। ब्राउज़र में GitHub का डिवाइस पेज खोलें और टर्मिनल में दिखाया गया कोड दर्ज करें।

   ```bash
   hive-manager auth github
   ```

6. Claude Code में साइन इन करें। ब्राउज़र का प्राधिकरण कोड चल रही कमांड में पेस्ट करें।

   ```bash
   hive-manager auth claude
   ```

   यदि पुराने इंस्टॉलर ने मैनेजर नहीं दिया है, तो सीधे प्रदाता की कमांड चलाएँ।

   ```bash
   env GH_BROWSER=true gh-setup-git-identity --web --skip-ssh-key
   claude auth login
   ```

7. Hive Mind telegram bot launch करें:

   **Links Notation का उपयोग करके (अनुशंसित):**

   ```
   screen -R bot # bot के लिए नया screen दर्ज करें

   umask 077
   cat > bot.lenv <<'LENV'
     TELEGRAM_BOT_TOKEN: YOUR_TELEGRAM_BOT_TOKEN
     TELEGRAM_ALLOWED_CHATS:
       -1002975819706
       -1002861722681
     TELEGRAM_HIVE_OVERRIDES:
       --all-issues
       --once
       --skip-issues-with-prs
       --attach-logs
       --verbose
       --no-tool-check
     TELEGRAM_SOLVE_OVERRIDES:
       --attach-logs
       --verbose
       --no-tool-check
     TELEGRAM_BOT_VERBOSE: true
   LENV
   chmod 600 bot.lenv
   hive-telegram-bot --configuration-file bot.lenv

   # screen से detach करने के लिए CTRL + A + D दबाएं
   ```

   **अलग-अलग command-line options का उपयोग करके:**

   ```
   screen -R bot # bot के लिए नया screen दर्ज करें

   read -rsp "Telegram bot token: " TELEGRAM_BOT_TOKEN
   echo
   export TELEGRAM_BOT_TOKEN
   hive-telegram-bot --allowed-chats "(
     -1002975819706
     -1002861722681
   )" --hive-overrides "(
     --all-issues
     --once
     --skip-issues-with-prs
     --attach-logs
     --verbose
     --no-tool-check
   )" --solve-overrides "(
     --attach-logs
     --verbose
     --no-tool-check
   )" --verbose

   # screen से detach करने के लिए CTRL + A + D दबाएं
   ```

   नोट: bot token प्राप्त करने के लिए आपको https://t.me/BotFather के साथ अपना खुद का bot register करना पड़ सकता है।

## Codex sign-in

जिस मशीन पर Codex चलाना है, वहाँ नीचे दी गई मैनेजर कमांड चलाएँ। दूसरी मशीन से `hive-manager --host deploy@your-server auth codex` चलाएँ। दिखाया गया डिवाइस प्राधिकरण URL खोलें और ब्राउज़र में कोड दर्ज करें। फिर लॉगिन स्थिति जाँचें।

```bash
hive-manager auth codex
hive-manager auth codex status
```

मैनेजर के बिना `codex login --device-auth` और `codex login status` सीधे चलाएँ। [Codex साइन-इन गाइड](./deployment/hive-manager.hi.md#headless-sign-in) देखें।

सामान्य सर्वर पर Codex अपनी कॉन्फ़िगरेशन और rollouts `~/.codex` में रखता है। पहला Hive Mind कार्य लॉगिन को साझा `~/.codex/.hive-mind-auth` डायरेक्टरी में ले जाता है और `~/.codex/auth.json` को उसकी ओर एक link के रूप में छोड़ देता है, इसलिए `codex login`, कार्य और Router sidecar एक ही क्रेडेंशियल इस्तेमाल करते हैं ([issue #4248](./case-studies/issue-4248/README.md))। पूरी Codex डायरेक्टरी का बैकअप लें। सबसे महत्वपूर्ण पथ हैं:

- `~/.codex/.hive-mind-auth/auth.json` (`~/.codex/auth.json` से linked)
- `~/.codex/.hive-mind-sqlite/` (`CODEX_SQLITE_HOME`)
- `~/.codex/.hive-mind-audit/`
- `~/.codex/config.toml`
- `~/.codex/sessions/` और `~/.codex/archived_sessions/`
