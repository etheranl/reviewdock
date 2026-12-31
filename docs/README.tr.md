<div align="center">
  <img src="../assets/icon.png" alt="ReviewDock" width="88" height="88" />
  <h1>ReviewDock</h1>
  <p><strong>Kodunuzu ve planlarınızı Orca içinde incelemek için Codex, Claude, Gemini, Devin ve Cursor'ı birlikte çalıştırın — gerçek hataları yakalayın, düzeltme planlarını onaylayın, geri alınabilir yamalar uygulayın, %100 yerel.</strong></p>
  <p>
    <a href="https://orca.dev/plugins/etheranl/reviewdock"><strong>Orca'da Aç →</strong></a> ·
    <a href="../CHANGELOG.md">v2.3.1 Değişiklikler</a> ·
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
  <img src="../assets/cover.png" alt="ReviewDock v2.1.1 — Orca için çoklu ajan kod ve plan inceleme, düzeltme planı onayı ve geri alınabilir yamalar" width="100%" />
</div>

---

## Neden ReviewDock?

- **8 Yapay Zeka Ajanıyla Kör Noktaları Yakalayın**: **Codex**, **Claude**, **Antigravity (Gemini/Claude)**, **Devin**, **Cursor**, **Pi**, **OpenCode** ve **MiMo Code** üzerinde paralel bağımsız denetimler çalıştırın; otomatik en güncel model izleme (`Latest`), ek yuvalar (`+`) ve `2x` konsensüs rozetiyle.
- **Birleşik Kod ve Mimari İnceleme Akışı — Anahtarsız Otomatik Yakınsama**: Her inceleme **hem somut uygulama hatalarını hem mimari/tasarım kalitesini birlikte** denetler ve 6 kapsam sunar (`Oto`, `Commit edilmemiş`, `Son commit`, `Dal`, `Tüm depo` ve `Tasarım / Plan (kod öncesi)`; temiz depoda veya Git dışı klasörde `Oto` otomatik olarak tasarım incelemesine geçer). `Tasarım / Plan (kod öncesi)` **hibrit girdi** (`0–3` isteğe bağlı tasarım belgesi + sohbet farkı), salt okunur kod tabanı doğrulaması ve yalnızca planı revize eden kod koruma sınırı sunar. `>= 2` inceleyiciyle üstteki **Nihai karar** seçicisinden **★ Lead Reviewer** seçilirse (salt okunur modda dahi) **1 nihai tasarım özeti** üretilir (çapraz inceleme atlanır); Lead seçilmezse muhafazakâr `issueResolutions` yakınsamasıyla **tur içi çapraz inceleme otomatik çalışır**.
- **Apple macOS HIG Kenar Çubuğu, Canlı Bulgular ve Çok Turlu Sayfalayıcı**: Çalışırken canlı ilerleyen bulguları izleyin, `◀ R1 / R2 ▶` ile önceki turları ve yama özetlerini salt okunur inceleyin, devam görünümünde **Otomatik Düzeltme** veya ekibi düzenleyin ve `fix-*.patch` LIFO ile yamaları tek tıkla geri alın.
- **%100 Yerel Öncelikli, Sıfır Telemetri**: Etkin Orca sohbetinizi yeniden kullanır (0 ek sekme), asla otomatik commit/push yapmaz, yalnızca **5 asgari yetki** ister ve Orca açık/koyu temasıyla 11 diline otomatik uyar.
- **Orca Eşleştirilmiş Uzak Cihazlar (Çapraz İşletim Sistemi Federasyonu)**: Eşleştirilmiş Orca sunucularındaki çalışma alanlarını (macOS ↔ Windows / Linux) otomatik algılar, uzak sunucuda kurulu ajan ve model kataloğunu keşfeder, profilleri ana bilgisayar bazında yalıtır, incelemeleri resmi federasyonla (`--on <environment>`) uzakta çalıştırır ve canlı ilerleme, bulgu defteri ve Markdown raporlarını ek yetki olmadan yerel kenar çubuğuna yansıtır.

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
      <img src="../assets/screenshot-dark.png" alt="6 kademeli kapsam, üstte Otomatik Düzeltme, Apple macOS HIG kenar çubuğu ve ek yuvalar" width="100%" />
      <p align="center"><strong>Birleşik Kurulum, Üstte Otomatik Düzeltme &amp; (+) Yuvalar</strong><br/><sub>6 kademeli kapsam, üstte Otomatik Düzeltme, macOS HIG kenar çubuğu, Codex Fast hook, Devin seçici ve (+) yuvalar</sub></p>
    </td>
    <td width="50%">
      <img src="../assets/screenshot-lead-flow.png" alt="Çok turlu sayfalayıcı, Lead kürasyonu, satır içi triyaj ve tur bazlı yama geri alma" width="100%" />
      <p align="center"><strong>Çok Turlu Sayfalayıcı, Lead Kürasyonu &amp; Tur Bazlı Geri Alma</strong><br/><sub>◀ R1 / R2 ▶ geçmiş sayfalayıcı, #1/#2 Lead sırası, satır içi triyaj, tur bazlı Geri Al ve kompakt alt çubuk</sub></p>
    </td>
  </tr>
  <tr>
    <td width="50%">
      <img src="../assets/screenshot-architecture.png" alt="Onaylanmış düzeltme planı, canlı bulgular, 48px Durdur çubuğu ve yerleşik Markdown okuyucu" width="100%" />
      <p align="center"><strong>Canlı Bulgular, Düzeltme Planı Onayı &amp; Rapor Okuyucu</strong><br/><sub>Düzenleme öncesi onaylı plan, canlı bulgu akışı, 48px Durdur çubuğu ve yerleşik Markdown okuyucu</sub></p>
    </td>
    <td width="50%">
      <img src="../assets/screenshot-light.png" alt="Yerel macOS açık teması, üstte Otomatik Düzeltme ve çok turlu bulgu defteri" width="100%" />
      <p align="center"><strong>macOS Açık Tema &amp; Yerel Öncelikli İncelik</strong><br/><sub>Yerel Orca tema belirteçleri, 11 dil, üstte Otomatik Düzeltme, çok turlu defter ve sıfır telemetri</sub></p>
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
| Geri alınabilir yamalar ve Bot Home koruması | LIFO **Geri Al / Yeniden Uygula** için `fix-origin.patch` / `fix-reviewer-<slot>.patch` kaydeder; düzeltmeyi inceleyici olmayan mevcut sohbet yapacaksa önce planını (`fix-plan.md`) paylaşıp inceleyici onayı aldıktan sonra koda dokunur; Orca Bots sohbetleri sıkı 1 tur salt okunur (`bot-home-readonly`) çalışarak `SOUL.md`, `MEMORY.md` ve `bot.json` dosyalarını korur. |
| İsteğe bağlı alt oturum otomatik kapatma | Varsayılan açık: tamamlanan işçileri serbest bırakır, yerel salt okunur parmak izleriyle (`sessions.db`, `~/.codex/sessions`) yalnızca ReviewDock geçici Devin CLI oturumlarını siler (`rm --force`) ve Codex incelemelerini kurtarılabilir arşivler (`codex archive`), ana sohbetinizi her zaman korur; kapatmak `--keep-open` iletir. |

## İsteğe Bağlı: `/cr` Sohbet Yeteneği

Herhangi bir proje sohbetinde `/cr` yazarak çok turlu inceleme başlatmak için `v2.3.1` sürümüne sabitlenmiş İngilizce yeteneği kurun:

```bash
mkdir -p ~/.agents/skills/cr
curl -fsSL https://raw.githubusercontent.com/etheranl/reviewdock/v2.3.1/skills/cr/SKILL.md -o ~/.agents/skills/cr/SKILL.md
```

<details>
<summary><strong>Tam Özellik Referansı, Komutlar ve Dosya Yolları</strong></summary>

- **Worktree Profilleri (`workspaceProfiles`)**: `~/.orca/cr-models.json` içinde 3 katmanlı miras (`.lock` + SHA-256 CAS).
- **6 Kademeli Birleşik Kapsam, Kod Öncesi Tasarım/Plan, Üstte Otomatik Düzeltme ve macOS Sabit Alt Çubuk**: `Oto` (temiz depoda tasarım incelemesine döner), `Commit edilmemiş`, `Son commit`, `Dal`, `Full repo` ve `Tasarım / Plan (kod öncesi)` (hibrit `0–3` belge + sohbet farkı, salt okunur kod doğrulaması, depo içi belge revizyonu veya `revised-proposal.md` + kod dışı değişiklik koruması); `findings-ledger.json` (`RD-NNN`); `>= 2` inceleyici + Lead doğrudan kürasyon, Lead yoksa otomatik çapraz inceleme; boşta ve devam edilebilir görünümlerde üstte **Otomatik Düzeltme** ve kompakt macOS sabit alt çubuk ile `owner-notes.md` (`0o600`) ve **Eksikleri yeniden dene (n)**.
- **Durdurma Yakınsaması ve Yerel Salt Okunur Önbellekler**: **Durdur**, kesilen turları daima `STOPPED` olarak kapatır. Model keşfi için yalnızca yerel salt okunur olarak `agent-model-catalog.db`, `profile-state.db`, `acp-messages` ve `devin models list` okunur; açıkça `--model` verilmedikçe etkin çalıştırma sırasında `devin acp` için `DEVIN_MODEL` uygulanır.
- **Komutlar**: `ReviewDock: Toggle Panel`, `ReviewDock: Start Workspace Review`, `ReviewDock: Refresh Model Catalog`; ortam değişkeni `REVIEWDOCK_UI_LOCALE`.

</details>

## Lisans

[MIT](../LICENSE) © [etheranl](https://github.com/etheranl)
