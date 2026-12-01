<div align="center">
  <img src="../assets/icon.png" alt="ReviewDock" width="88" height="88" />
  <h1>ReviewDock</h1>
  <p><strong>Orca için Çok Ajanlı Kod İnceleme Çalışma Alanı</strong></p>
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
  <p>
    <a href="https://orca.dev/plugins/etheranl/reviewdock">Orca Eklenti Sayfası</a> ·
    <a href="../CHANGELOG.md">Değişiklik Günlüğü</a> ·
    <a href="../LICENSE">MIT Lisansı</a>
  </p>
  <img src="../assets/cover.png" alt="ReviewDock Kapağı" width="100%" />
</div>

---

**ReviewDock**, [Orca](https://orca.dev) için yerel öncelikli kenar çubuğu ve durum çubuğu inceleme çalışma alanıdır. 8 yapay zeka ajanı arasından 1–N inceleyici seçin, modelleri ve akıl yürütme düzeyini tek yerden yönetin, maksimum tur kalite kapısı uygulayın ve odaklanılan projede paralel salt okunur denetimler başlatın — sıfır dış ağ çağrısı, sıfır proxy ve Orca'nın dil ve temasına tam otomatik uyum.

## Hızlı Başlangıç

1. **ReviewDock'u kurun**:
   - **CLI**:
     ```bash
     orca plugin install etheranl/reviewdock
     ```
   - **Orca Arayüzü**: **Settings → Plugins → Add plugin → From a Git URL…** menüsüne `https://github.com/etheranl/reviewdock` girin (veya [Orca Eklenti Sayfası](https://orca.dev/plugins/etheranl/reviewdock) üzerinden kurun).
   *(Kod eklentisi ilk kez etkinleştirilmeden önce Orca izin listesini ve `--approve <fingerprint>` onay komutunu gösterir.)*
2. **Paneli açın**: durum çubuğundaki `ReviewDock` öğesine tıklayın (veya `ReviewDock: Toggle Panel`).
3. **Kadroyu seçin**: ön ayar (`Hızlı` / `Dengeli` / `Derin`) seçin veya modelleri, düzeyi ve inceleyicileri özelleştirin.
4. **İncelemeyi başlatın**:
   - Odaklanılan çalışma alanında **Codex** dahil seçili tüm inceleyicileri tek tıkla paralel başlatmak ve bağımsız raporları `~/.orca/cr-reports/` altına kaydetmek için **Başlat** düğmesine tıklayın.
   - *(İsteğe bağlı)* Çok turlu otomatik **inceleme → düzeltme → doğrulama** döngüsü için [`skills/cr/SKILL.md`](../skills/cr/SKILL.md) kuruluysa proje sohbetinde `/cr` yazın.

## Temel Özellikler

- **Paralel Çok Ajanlı Denetimler**: tek ana inceleyici veya 2–3+ ajanı paralel (Codex + Antigravity + Devin) aynı değişiklik üzerinde çalıştırıp bağımsız Markdown raporlarını `~/.orca/cr-reports/` altına kaydeder.
- **8 Yapay Zeka Ajanı, Yerel Katalog Keşfi**: **Codex**, **Devin** (Fusion olmadan 3 aşamalı seçici, isteğe bağlı `DEVIN_MODEL` kancası), **Antigravity**, **Cursor**, **Claude**, **Pi**, **MiMo Code** ve **OpenCode** desteği; macOS, Linux ve Windows yerel önbelleklerini otomatik tarar.
- **İngilizce Taban, Orca'nın 11 Dilini İzler**: varsayılan olarak İngilizce çalışır ve Orca'nın `uiLanguage` (`en`, `zh`, `zh-Hant`, `ko`, `ja`, `es`, `fr`, `pt`, `ru`, `tr`, `de`) ayarına göre paneli, durum çubuğunu, komutları ve oluşturulan rapor dilini otomatik uyarlar (`REVIEWDOCK_UI_LOCALE` ile sabitlenebilir).
- **Maksimum Tur Kalite Kapısı**: `maxRounds` (`1–20`) ve **Limitte otomatik geç** bağımsız ayarlanır. Çözülmemiş **Medium / High** bulgular her zaman engeller; limitte Medium/High kalmamışsa otomatik geçiş düşük notları engellemeden listeler.
- **Canlı İlerleme, Tur Eşitleme ve Durdurma Kontrolü**: hem kenar çubuğu hem sohbet `/cr` turları için ajan durumunu, tur sayısını ve `Yüksek / Orta / Düşük` bulgu sayılarını otomatik eşitler. **Durdur** aktif tüm ajanlara durup o ana kadar bulunan kusurları listelemelerini bildirir; **Sıfırla** seçili inceleyicilerle mevcut inceleme durumunu birlikte temizler.
- **İsteğe Bağlı Doğrudan Düzeltme ve Çapraz İnceleme (varsayılan kapalı)**: varsayılan olarak katı salt okunurdur; açıkken de `git commit`, `push` veya dal değişimi yasaktır. Tek ajanda doğrudan düzeltir ve doğrular; çoklu ajanda paralel salt okunur denetim sonrası bulgu tespit eden her inceleyici kendi bulgularını sırayla düzeltir (`fix-summary-<agent>.md`) ve `N + 1`. turda eşler birbirlerinin düzeltmelerini çapraz inceler.
- **Tamamlanan Sekmeleri Otomatik Kapatma ve Kısa Özet Arşivi (varsayılan açık)**: inceleme/düzeltme tamamlanınca açılan sekmeleri otomatik kapatır; bağlamı kaybetmemek için `~/.orca/cr-reports/` altında özlü `review-summary.md`, `LATEST-SUMMARY.md` ve `HISTORY.md` dosyalarını (Git çalışma ağacını kirletmeden) saklar.
- **Yerel Arayüz & Güvenlik**: Orca açık/koyu `--orca-*` belirteçleri, sürükle-bırak ve klavye sıralaması (`↑`/`↓`/`←`/`→`), sıkı yerel çalışma alanı yalıtımı, idempotent takip ve `.lock` + SHA-256 ile fail-closed `~/.orca/cr-models.json` kaydı. Sıfır CDN, sıfır telemetri, sıfır proxy.

## Ekran Görüntüleri

<p align="center">
  <img src="../assets/screenshot-dark.png" alt="ReviewDock Koyu Tema" width="49%" />
  <img src="../assets/screenshot-light.png" alt="ReviewDock Açık Tema" width="49%" />
</p>

## Desteklenen Ajanlar ve Başlatma

| Ajan | Doğrudan Kanal | Model | Akıl Yürütme | Hız | Notlar |
| --- | --- | :---: | :---: | :---: | --- |
| **Codex** | `orca agent launch` | ✅ | ✅ | — | Yerel Orca kataloğundan bulunur; Fast istemci ayarını izler |
| **Devin** | Kontrollü `devin -p` CLI | ✅ | Model ID ile | ✅ | Güven korunur; isteğe bağlı `DEVIN_MODEL` kancası |
| **Antigravity** | `orca agent launch` | ✅ | ✅ | ✅ | Yerel Orca kataloğundan keşfedilir |
| **Claude** | `orca agent launch` | ✅ | ✅ | Varyant ID | Bağımsız hızlı mod istemci ayarını izler |
| **Cursor** | `orca agent launch` | ✅ | — | ✅ | `auto` ve açık model ID desteği |
| **Pi** | `orca agent launch` | ✅ | ✅ | ✅ | Düzeyi `--thinking` parametresine eşler |
| **OpenCode** | `orca agent launch` | ✅ | — | ✅ | `default` veya açık model ID |
| **MiMo Code** | `orca agent launch` | — | — | — | Model ve hız istemci ayarını izler |

## Komutlar ve İsteğe Bağlı `/cr` Becerisi

Orca Komut Paleti'nde **ReviewDock** arayın:
- `ReviewDock: Toggle Panel` — kenar çubuğu panelini aç/kapat
- `ReviewDock: Start Workspace Review` — odaklanılan çalışma alanında salt okunur inceleme başlat
- `ReviewDock: Cycle Review Preset` — Hızlı / Dengeli / Derin arası geçiş
- `ReviewDock: Refresh Model Catalog` — yerel önbellekleri ve dili yenile

İsteğe bağlı `/cr` becerisini tek satırda kurun (repoyu klonlamadan):
```bash
mkdir -p ~/.agents/skills/cr
curl -fsSL https://raw.githubusercontent.com/etheranl/reviewdock/main/skills/cr/SKILL.md -o ~/.agents/skills/cr/SKILL.md
```

## Yapılandırma ve Yollar

| Yol / Değişken | Amaç |
| --- | --- |
| `~/.orca/cr-models.json` | Kalıcı yapılandırma (inceleyiciler, modeller/düzeyler/hızlar, ön ayarlar, düzen ve politika). |
| `~/.orca/cr-reports/<project>/<runId>/` | Her çalıştırmaya özel dizin (`run-meta.json`, `spec-<agent>.md`, `<agent>-review.md`). |
| `REVIEWDOCK_UI_LOCALE` | Sabit dil belirlemek için isteğe bağlı ortam değişkeni (ör. `tr`, `en`, `zh`, `ja`). |

## İzinler ve Gizlilik

`trusted-worker` eklentisi olarak yalnızca iki asgari izin ister:
- `workspace:read` — odaklanılan yerel projeyi doğru hedeflemek için.
- `workspace:write` — durum çubuğundan sağ kenar çubuğunu açıp kapatmak için.

Devin kartındaki **Yeni terminallere uygula** yalnızca resmi `devin` başlatmalarında `DEVIN_MODEL` tanımlar.

## Sık Sorulan Sorular

- **«Başlat» ile `/cr` arasındaki fark nedir?**  
  Yan paneldeki **Başlat**, Codex dahil seçili tüm inceleyicileri tek tıkla doğrudan paralel çalıştırır. Çok turlu otomatik **inceleme → düzeltme → doğrulama** döngüsü istediğinizde (isteğe bağlı beceri kuruluysa) proje sohbetinde `/cr` yazın.
- **Panel ve rapor dilini nasıl değiştiririm?**  
  Varsayılan taban İngilizce'dir ve **Orca Ayarları → Dil** içindeki 11 dili otomatik izler. Değişiklikten sonra sağ üstten yenileyin.
- **Yeni eklenen bir model görünmüyor.**  
  Sağ üstteki yenileme simgesine tıklayın (veya `ReviewDock: Refresh Model Catalog`).

## Geliştirme ve Test

```bash
orca plugin validate .          # Manifest, izinler ve varlıkları doğrula
orca plugin test .              # Tüm yalıtılmış testler (gerçek Chromium CSP DOM dahil)
orca plugin dev watch .         # Geliştirme sırasında canlı yeniden yükleme
orca plugin release-entry . --json
```

## Lisans

[MIT](../LICENSE) © [etheranl](https://github.com/etheranl)
