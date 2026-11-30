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
    <a href="../CHANGELOG.md">Değişiklik Günlüğü</a> ·
    <a href="../LICENSE">MIT Lisansı</a>
  </p>
  <img src="../assets/cover.png" alt="ReviewDock Kapağı" width="100%" />
</div>

---

**ReviewDock**, [Orca](https://orca.dev) için çok ajanlı kod incelemesini temiz ve tekrarlanabilir bir iş akışına dönüştüren, yerel öncelikli kenar çubuğu ve durum çubuğu çalışma alanıdır. 8 yapay zeka ajanı arasından 1–N inceleyici seçin, modelleri ve akıl yürütme düzeyini tek yerden ayarlayın, maksimum tur kalite kapısı uygulayın ve odaklanılan çalışma alanına paralel salt okunur denetimler başlatın — sıfır dış ağ çağrısı, sıfır proxy ve Orca'nın yerel arayüz dilleri ile temalarına tam uyum.

## Hızlı Başlangıç

1. **ReviewDock'u kurun**:
   ```bash
   orca plugin install etheranl/reviewdock
   ```
   *(Kod çalıştıran bir eklentiyi ilk kez etkinleştirmeden önce Orca istenen izinleri ve onay için `--approve <fingerprint>` komutunu gösterir.)*
2. **Paneli açın**: Orca durum çubuğundaki `ReviewDock` öğesine tıklayın (veya komut paletinden `ReviewDock: Toggle Panel` komutunu çalıştırın).
3. **İnceleme kadronuzu ayarlayın**: Bir ön ayar (`Hızlı` / `Dengeli` / `Derin`) seçin veya her ajan için model, akıl yürütme düzeyi ve seçili inceleyicileri özelleştirin.
4. **İncelemeyi başlatın**:
   - Odaklanılan çalışma alanında anında tek turlu salt okunur denetim için **Başlat** düğmesine tıklayın.
   - Çok turlu **inceleme → düzeltme → yeniden doğrulama** döngüsü (Codex koordinatör oturumları dahil) için **/cr Kopyala**'ya tıklayıp proje sohbetine yapıştırın ([`skills/cr/SKILL.md`](../skills/cr/SKILL.md) kuruluysa).

## Temel Özellikler

- **Çoklu Seçimli Ortak İnceleme**: Tek bir ana inceleyiciyle veya 2–3+ ajanı paralel birleştirerek (ör. Codex + Antigravity + Devin) aynı değişiklik üzerinde çalışın; tüm raporlar `~/.orca/cr-reports/` altında bağımsız Markdown dosyaları olarak saklanır.
- **Yerel Katalog Keşifli 8 Yapay Zeka Ajanı**:
  - **Codex**, **Devin** (Sağlayıcı → Model Ailesi → Akıl Yürütme Düzeyi üç aşamalı seçici, Fusion olmadan tek model ve yeni terminaller için isteğe bağlı **Yeni terminallere uygula** `DEVIN_MODEL` kancası), **Antigravity**, **Cursor**, **Claude**, **Pi**, **MiMo Code** ve **OpenCode** desteği.
  - macOS, Linux ve Windows üzerinde yerel Orca (`agent-model-catalog.db`) ve Devin Desktop önbelleklerini otomatik okur; erişilemezse yerleşik kataloğa geçer.
- **Orca'nın Yerel Dilini İzler (11 Dil)**:
  - Orca profil veritabanından `uiLanguage` (`en`, `zh`, `zh-Hant`, `ko`, `ja`, `es`, `fr`, `pt`, `ru`, `tr`, `de`) ayarını otomatik algılar; kenar çubuğu ve durum çubuğu ipuçlarını dil karışımı olmadan yerelleştirir.
  - Orca `system` ayarlıyken sistem diline döner; manuel sabitleme için `REVIEWDOCK_UI_LOCALE=<locale>` desteklenir.
- **Ön Ayarlar ve Yerel Tasarım Kalitesi**:
  - Tek tıkla **Hızlı**, **Dengeli** ve **Derin** ön ayarları 8 ajanı senkronize ederken `~/.orca/cr-models.json` içindeki özel ön ayarlarınızı korur.
  - Kart başlıklarını sürükleyip bırakarak (veya tutamaçta `↑` / `↓` / `←` / `→` tuşlarıyla) ajan sırasını değiştirin ve **Ana Ajanlar** ile **Diğer Ajanlar** arasında taşıyın.
  - Orca'nın açık/koyu `--orca-*` renk belirteçlerine, `prefers-reduced-motion` ve `prefers-reduced-transparency` tercihlerine yerel uyum sağlar.
- **Maksimum Tur Kalite Kapısı**:
  - `maxRounds` (`1–20`) değerini ve **Limitte otomatik geç** anahtarını bağımsız yapılandırın.
  - Çözülmemiş herhangi bir **Medium / High** bulgu her zaman engelleyicidir. Limite ulaşıldığında Medium/High kalmamışsa otomatik geçiş açıkken düşük öncelikli notlar engellemeden listelenir; kapalıyken bunlar için de onay veya düzeltme gerekir.
- **Yerel Öncelikli Güvenlik ve Güvenilirlik**:
  - **Sıkı çalışma alanı yalıtımı**: odaklanılan yerel çalışma alanı kimliğini ve realpath/symlink sınırlarını doğrular; `/`, `$HOME`, `/tmp`, `/var/folders` ve bot dizinlerini engeller (Git worktree ve Git dışı klasörlerle uyumludur).
  - **İdempotent başlatma kaydı ve çakışmasız raporlar**: her ajan durumunu kaydederek yeniden denemelerde çift başlatmayı önler ve her çalıştırmayı ayrı dizine yazar.
  - **Fail-closed yapılandırma kaydı**: `~/.orca/cr-models.json` dosyasını özel `.lock`, SHA-256 doğrulaması ve atomik yeniden adlandırma ile yazar; bozuk dosyayı sessizce ezmez.
  - **%100 çevrimdışı ve proxy'siz**: harici CDN, telemetri, `*_BASE_URL` veya OAuth yönlendirmesi yoktur.

## Desteklenen Ajanlar ve Başlatma Yetenekleri

| Ajan | Doğrudan Kanal | Model | Akıl Yürütme | Hız | Notlar |
| --- | --- | :---: | :---: | :---: | --- |
| **Codex** | Sohbet `/cr` oturumu | ✅ | ✅ | — | Proje sohbeti koordinatör oturumuyla çalışır; panelde `/cr Kopyala` bulunur |
| **Devin** | Kontrollü `devin -p` CLI | ✅ | Model ID ile | ✅ | Çalışma alanı güvenini korur; isteğe bağlı `DEVIN_MODEL` kancası |
| **Antigravity** | `orca agent launch` | ✅ | ✅ | ✅ | Yerel Orca kataloğundan otomatik keşfedilir |
| **Claude** | `orca agent launch` | ✅ | ✅ | Varyant ID ile | Tek başına hızlı mod Claude istemci ayarını izler |
| **Cursor** | `orca agent launch` | ✅ | — | ✅ | `auto` ve açık model ID'lerini destekler |
| **Pi** | `orca agent launch` | ✅ | ✅ | ✅ | Düzeyi Pi `--thinking` parametresine eşler |
| **OpenCode** | `orca agent launch` | ✅ | — | ✅ | `default` veya açık model ID kullanır |
| **MiMo Code** | `orca agent launch` | — | — | — | Model ve hız MiMo Code istemci ayarını izler |

## Komutlar ve İsteğe Bağlı `/cr` Becerisi

Orca Komut Paleti'ni açıp **ReviewDock** arayın:
- `ReviewDock: Toggle Panel` — kenar çubuğu panelini açar/kapatır (durum çubuğu tıklamasıyla aynı)
- `ReviewDock: Start Workspace Review` — odaklanılan çalışma alanı için salt okunur inceleme başlatır
- `ReviewDock: Cycle Review Preset` — Hızlı / Dengeli / Derin ön ayarları arasında geçiş yapar
- `ReviewDock: Refresh Model Catalog` — yerel Orca/Devin model önbelleklerini ve arayüz dilini yeniler

Sohbette çok turlu `/cr` orkestrasyonunu etkinleştirmek için:
```bash
mkdir -p ~/.agents/skills/cr
cp skills/cr/SKILL.md ~/.agents/skills/cr/SKILL.md
```

## Yapılandırma ve Dosya Konumları

| Yol / Değişken | Amaç |
| --- | --- |
| `~/.orca/cr-models.json` | Kalıcı ReviewDock yapılandırması (inceleyiciler, ajan modelleri/düzeyleri/hızları, ön ayarlar, düzen ve tur politikası). |
| `~/.orca/cr-reports/<project>/<runId>/` | Her çalıştırma için yalıtılmış dizin (`run-meta.json`, `spec-<agent>.md` ve `<agent>-review.md` raporları). |
| `REVIEWDOCK_UI_LOCALE` | Orca arayüz dili yerine sabit dil kullanmak için isteğe bağlı ortam değişkeni (ör. `tr`, `en`, `zh`, `ja`, `de`). |

## İzinler ve Gizlilik

ReviewDock bir Orca `trusted-worker` eklentisi olarak yalnızca iki asgari izin ister:
- `workspace:read` — incelemenin tam olarak odaklandığınız projede çalışması için yerel çalışma alanı bilgilerini okur.
- `workspace:write` — durum çubuğu öğesine tıklandığında Orca sağ kenar çubuğunu açıp kapatır.

Devin kartındaki **Yeni terminallere uygula** yalnızca resmi `devin` başlatmalarında `DEVIN_MODEL` ayarlar; genel ajan yapılandırmalarını değiştirmez veya proxy eklemez.

## Sık Sorulan Sorular

- **Codex neden proje sohbetine `/cr` yapıştırmamı istiyor?**  
  Codex incelemeleri düzeltmeleri, tekrar kontrolleri ve geçmişi çalışma alanınıza bağlı tutmak için koordinatör sohbet oturumunda çalışır. ReviewDock çalışma dizinini hazırlar ve tek tıkla tam komutu kopyalar.
- **Panel dilini nasıl değiştiririm?**  
  ReviewDock, **Orca Ayarları → Dil** içindeki 11 yerleşik dili otomatik takip eder. Değiştirdikten sonra sağ üstteki yenileme düğmesine tıklamanız (veya paneli yeniden açmanız) yeterlidir.
- **Orca veya Devin'de yeni model ekledim ama listede görünmüyor.**  
  Sağ üstteki yenileme simgesine tıklayın (veya `ReviewDock: Refresh Model Catalog` komutunu çalıştırın).

## Ekran Görüntüleri

<p align="center">
  <img src="../assets/screenshot-dark.png" alt="ReviewDock Koyu Tema" width="49%" />
  <img src="../assets/screenshot-light.png" alt="ReviewDock Açık Tema" width="49%" />
</p>

## Geliştirme ve Test

```bash
# Manifest, izinler, simge, kapak ve ekran görüntülerini doğrula
orca plugin validate .

# Tüm yalıtılmış test paketini çalıştır (gerçek Chromium CSP testleri dahil)
orca plugin test .

# Geliştirme sırasında Orca içinde canlı yeniden yükleme
orca plugin dev watch .

# HEAD üzerinden katalog yayın girişi oluştur
orca plugin release-entry . --json
```

## Lisans

[MIT](../LICENSE) © [etheranl](https://github.com/etheranl)
