<div align="center">
  <img src="../assets/icon.png" alt="ReviewDock" width="88" height="88" />
  <h1>ReviewDock</h1>
  <p><strong>Codex, Claude, Gemini, Devin ve Cursor kodunuzu ve mimarinizi Orca içinde birlikte incelesin — %100 yerel.</strong></p>
  <p>
    <a href="https://orca.dev/plugins/etheranl/reviewdock"><strong>Orca'da Aç →</strong></a> ·
    <a href="../CHANGELOG.md">v1.7.0 Değişiklikler</a> ·
    <a href="../LICENSE">MIT Lisansı</a> ·
    <span>11 Dil</span>
  </p>
  <p>
    <a href="../README.md">English</a> ·
    <a href="README.zh-CN.md">简体中文</a> ·
    <a href="README.zh-TW.md">繁體中文</a> ·
    <a href="README.ja.md">日本語</a> ·
    <a href="README.ko.md">한국어</a> ·
    <a href="README.es.md">Español</a> ·
    <a href="README.fr.md">Français</a> ·
    <a href="README.pt.md">Português</a> ·
    <a href="README.ru.md">Русский</a> ·
    <strong>Türkçe</strong> ·
    <a href="README.de.md">Deutsch</a>
  </p>
  <img src="../assets/cover.png" alt="ReviewDock v1.7.0 — Orca için Çoklu Ajan Kod ve Mimari İnceleme Tezgâhı" width="100%" />
</div>

---

## Neden ReviewDock?

- **8 Yapay Zeka Ajanıyla Kör Noktaları Yakalayın**: **Codex**, **Claude**, **Antigravity (Gemini/Claude)**, **Devin**, **Cursor**, **Pi**, **OpenCode** ve **MiMo Code** üzerinde paralel bağımsız denetimler çalıştırın; aynı araçta çok modelli ek yuvalar (`+`) ve `2x` konsensüs rozetiyle.
- **★ Lead Reviewer Gürültüyü Eler**: İsteğe bağlı bir **★ Lead Reviewer**, yinelenen bulguları kök nedenlerde birleştirir, engelleyicileri `#1/#2` sıralar, 2.+ tur düzeltme farklarını denetler, önem derecesini yeniden değerlendirir ve yanlış pozitif veya aşırı mühendisliği eler.
- **Birleşik Kod ve Mimari İnceleme Akışı — Anahtarsız Otomatik Yakınsama**: Her inceleme **hem somut uygulama hatalarını hem mimari/tasarım kalitesini birlikte** denetler ve 6 kapsam sunar (`Oto`, `Commit edilmemiş`, `Son commit`, `Dal`, `Tüm depo` ve `Mevcut sohbet / tasarım`; temiz depoda veya Git dışı klasörde `Oto` otomatik olarak `Mevcut sohbet / tasarım` kapsamına geçer). `>= 2` inceleyiciyle **★ Lead Reviewer** seçilirse doğrudan Lead kürasyonu çalışır (çapraz inceleme atlanır); Lead seçilmezse **tur içi eşler arası çapraz inceleme otomatik çalışır**. **Otomatik düzeltme** (`fix-*.patch` LIFO) veya isteğe bağlı notlarla salt okunur duraklama desteklenir.
- **%100 Yerel Öncelikli, Sıfır Telemetri**: Etkin Orca sohbetinizi yeniden kullanır (0 ek sekme), asla otomatik commit/push yapmaz, bulut/proxy kullanmaz ve Orca açık/koyu temasıyla 11 diline otomatik uyar.

## 2 Adımda Hızlı Başlangıç

1. **Orca'ya Kurun**: [**Orca'da Aç**](https://orca.dev/plugins/etheranl/reviewdock) bağlantısına tıklayın veya çalıştırın:
   ```bash
   orca plugin install etheranl/reviewdock
   ```
   *(Veya Orca arayüzü: **Ayarlar → Eklentiler → Eklenti ekle → Git URL'sinden…** → `https://github.com/etheranl/reviewdock`. Etkinleştirme öncesi tam 5 yetki gösterilir.)*
2. **Kapsam ve İnceleyicileri Seçip Başlat'a Tıklayın**: Durum çubuğundan `ReviewDock`'u açın, kapsamı ve inceleyicileri (**★ Lead** seçerseniz doğrudan kürasyon, seçmezseniz otomatik çapraz inceleme) seçip **Başlat**'a basın — raporlar, sıralı bulgu defteri, `file:line` atlamaları ve geri alınabilir yamalar kenar çubuğunda belirir.

## Görsel Vitrin

<table>
  <tr>
    <td width="50%">
      <img src="../assets/screenshot-dark.png" alt="Lead sıralaması, 2x konsensüs ve yama geri alma ile kürasyonlu bulgu defteri" width="100%" />
      <p align="center"><strong>Kürasyonlu Bulgu Defteri ve Yama Geri Alma</strong><br/><sub>#1/#2 Lead sırası, 2x konsensüs, gürültü eleme, satır içi triyaj, Geri Al ve manuel +1 tur</sub></p>
    </td>
    <td width="50%">
      <img src="../assets/screenshot-lead-flow.png" alt="Lead Reviewer düğmesi, canlı rol akışı ve Codex Fast" width="100%" />
      <p align="center"><strong>★ Lead Reviewer, Üstte Otomatik Düzeltme ve Codex Fast</strong><br/><sub>6 kademeli birleşik kapsam, üstte Otomatik Düzeltme, kompakt macOS sabit alt çubuk, Codex Fast hook ve Devin seçici</sub></p>
    </td>
  </tr>
  <tr>
    <td width="50%">
      <img src="../assets/screenshot-architecture.png" alt="Mimari çapraz inceleme, yerleşik okuyucu ve sahip notu ile devam" width="100%" />
      <p align="center"><strong>Otomatik Çapraz İnceleme ve Sahip Notu Devamı</strong><br/><sub>Lead olmadan otomatik çapraz inceleme veya Lead doğrudan kürasyonu, yerleşik Markdown okuyucu ve sahip notları</sub></p>
    </td>
    <td width="50%">
      <img src="../assets/screenshot-light.png" alt="Sürükle-bırak ve 11 dille uyarlanabilir Orca açık teması" width="100%" />
      <p align="center"><strong>Açık Tema ve Yerel Öncelikli İncelik</strong><br/><sub>Yerel Orca tema belirteçleri, 11 dil, sürükle-bırak sıralama ve çok modelli (+) yuvalar</sub></p>
    </td>
  </tr>
</table>

## Desteklenen Ajanlar

| Ajan | Kanal | Model | Düzey | Hız / Fast | Notlar |
| --- | --- | :---: | :---: | :---: | --- |
| **Codex** | `orca orchestration` / `agent launch` | ✅ | ✅ | Terminal CLI (`serviceTier`) | Yerel Orca kataloğu; isteğe bağlı **Fast**, yalnızca etkin çalıştırma sırasında terminalde `-c service_tier=priority` ekler |
| **Devin** | `orca orchestration` / `agent launch` | ✅ | Model kimliğiyle | ✅ | 3 aşamalı Sağlayıcı → Aile → Düzey seçici; etkin çalıştırmaya özel `DEVIN_MODEL` hook |
| **Antigravity** | `orca orchestration` / `agent launch` | ✅ | ✅ | ✅ | Yerel katalog (`z1:` Zstd); `+` ek yuvalar desteklenir |
| **Claude** | `orca orchestration` / `agent launch` | ✅ | ✅ | Varyant kimliğiyle | Bağımsız Fast istemci ayarını izler |
| **Cursor** | `orca orchestration` / `agent launch` | ✅ | — | ✅ | `auto` ve açık model kimlikleri |
| **Pi** | `orca orchestration` / `agent launch` | ✅ | ✅ | ✅ | Düzeyi `--thinking` olarak eşler |
| **OpenCode** | `orca orchestration` / `agent launch` | ✅ | — | ✅ | `default` veya açık model kimliği |
| **MiMo Code** | `orca orchestration` / `agent launch` | — | — | — | İstemci ayarını izler |

## İzinler ve Yerel Güvenlik

ReviewDock, **5 asgari yetki** ile `trusted-worker` eklentisi olarak çalışır — sıfır bulut API'si, sıfır telemetri, sıfır proxy ve sıfır otomatik Git commit:

| Yetki / Mekanizma | Kesin Yerel Kapsam |
| --- | --- |
| `workspace:read` / `workspace:write` | Odaklı çalışma alanını okur, kenar çubuğunu açar/kapatır ve editörde `file:line` satırına atlar. |
| `agent:read` / `agent:launch` / `terminal:send` | Etkin Orca sohbet/terminalinizi yeniden kullanır (0 ek sekme), inceleyicileri paralel başlatır ve durdurma sinyali gönderir. |
| Kapsamlı `agent.launch.before` kancaları | `-c service_tier=priority` (Codex CLI) veya `DEVIN_MODEL` değerini **yalnızca o çalışma alanında etkin bir ReviewDock turu sürerken** uygular — `~/.codex/config.toml` veya ilgisiz oturumlara dokunmaz. |
| Geri alınabilir yamalar ve Bot Home koruması | LIFO **Geri Al / Yeniden Uygula** için `fix-origin.patch` / `fix-reviewer-<slot>.patch` kaydeder; Orca Bots sohbetleri sıkı 1 tur salt okunur (`bot-home-readonly`) çalışarak `SOUL.md`, `MEMORY.md` ve `bot.json` dosyalarını korur. |
| İsteğe bağlı alt oturum otomatik kapatma | Varsayılan açık: tamamlanan işçileri serbest bırakır, yerel salt okunur parmak izleriyle (`sessions.db`, `~/.codex/sessions`) yalnızca ReviewDock geçici Devin CLI oturumlarını siler (`rm --force`) ve Codex incelemelerini kurtarılabilir arşivler (`codex archive`), ana sohbetinizi her zaman korur; kapatmak `--keep-open` iletir. |

## İsteğe Bağlı: `/cr` Sohbet Yeteneği

Herhangi bir proje sohbetinde `/cr` yazarak çok turlu inceleme başlatmak için `v1.7.0` sürümüne sabitlenmiş İngilizce yeteneği kurun:

```bash
mkdir -p ~/.agents/skills/cr
curl -fsSL https://raw.githubusercontent.com/etheranl/reviewdock/v1.7.0/skills/cr/SKILL.md -o ~/.agents/skills/cr/SKILL.md
```

<details>
<summary><strong>Tam Özellik Referansı, Komutlar ve Dosya Yolları</strong></summary>

- **Worktree Profilleri (`workspaceProfiles`)**: `~/.orca/cr-models.json` içinde 3 katmanlı miras (`.lock` + SHA-256 CAS).
- **6 Kademeli Birleşik Kapsam, Üstte Otomatik Düzeltme ve macOS Sabit Alt Çubuk**: `Oto` (temiz depoda `Mevcut sohbet / tasarım` kapsamına döner), `Commit edilmemiş`, `Son commit`, `Dal`, `Full repo` ve `Mevcut sohbet / tasarım`; `findings-ledger.json` (`RD-NNN`); `>= 2` inceleyici + Lead doğrudan kürasyon, Lead yoksa otomatik çapraz inceleme; boşta ve devam edilebilir görünümlerde üstte **Otomatik Düzeltme** ve kompakt macOS sabit alt çubuk ile `owner-notes.md` (`0o600`) ve **Eksikleri yeniden dene (n)**.
- **Durdurma Yakınsaması ve Yerel Salt Okunur Önbellekler**: **Durdur**, kesilen turları daima `STOPPED` olarak kapatır. Model keşfi için yalnızca yerel salt okunur olarak `agent-model-catalog.db`, `profile-state.db`, `acp-messages` ve `devin models list` okunur; açıkça `--model` verilmedikçe etkin çalıştırma sırasında `devin acp` için `DEVIN_MODEL` uygulanır.
- **Komutlar**: `ReviewDock: Toggle Panel`, `ReviewDock: Start Workspace Review`, `ReviewDock: Refresh Model Catalog`; ortam değişkeni `REVIEWDOCK_UI_LOCALE`.

</details>

## Lisans

[MIT](../LICENSE) © [etheranl](https://github.com/etheranl)
