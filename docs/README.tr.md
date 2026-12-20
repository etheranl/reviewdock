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

- **Aktif Sohbeti Yeniden Kullanma & Yerel Orca Orkestrasyonu (0 Ek Sekme)**: Açık ve en aktif yerel Orca sohbetinizi (`orca agent send`, Orca `1.4.287+`) veya odaktaki ajan terminalini yeniden kullanır ve **Codex** ile **Devin** dâhil 8 inceleyiciyi **Orca Orchestration** (`orca orchestration worker-start`) üzerinden paralel başlatır. Biten işçiler otomatik serbest bırakılır, sohbetiniz korunur (eski sürümlerde tek koordinatöre otomatik geçiş).
- **Proje / Worktree Başına Bağımsız Profiller (`workspaceProfiles`)**: Her worktree için inceleyicileri, modelleri/düzeyleri/hızları, ön ayarları, inceleme politikasını ve çalışma alanı odağını `~/.orca/cr-models.json` içinde ayrı ayrı saklar (hedef Git deposunu asla kirletmez). 3 katmanlı çözümleme (**mevcut worktree geçersiz kılması → düzenlenene/başlatılana dek salt okunur aynı depo sibling mirası → genel varsayılan**) ve tek tıkla **Genel varsayılan yap** / **Varsayılana dön** üst çubuğu sunar.
- **2 Modlu İnceleme Seçici (`Kod` / `Mimari`)**: **Kod** incelemesi ile **Mimari** ve teknik tasarım incelemesi arasında geçiş yapın (worktree başına 3 katmanlı mirasla kalıcıdır). **Mimari** modunda temiz bir Git ağacı incelemeyi asla engellemez (otomatik olarak depo mimarisi + sohbet önerisine geçer), yeniden kullanılan koordinatör sohbet paralel başlatmadan önce öneriyi `<reportDir>/proposal-brief.md` dosyasına özetler ve **hem `autoFix` hem de `fixWithReviewer` anahtarları desteklenir** (hedefe duyarlı düzenleme: kod depolarında geri alınabilir `fix-*.patch` ile kod/belge düzenler veya sohbet önerilerinde `proposal-brief.md` / `round-<r>/revised-proposal.md` dosyasını revize eder; yalnızca `bot-home-readonly` tek turlu salt okunur kalır).
- **Orca Bots Alanı Desteği**: ReviewDock'u doğrudan herhangi bir Orca Bot sohbetinden başlatarak ek hedef seçimi olmadan **mevcut sohbeti** inceleyin (`bot-home-readonly`, tek turlu salt okunur denetim; sohbet bağlamını `proposal-brief.md` içine özetlerken `SOUL.md`, `MEMORY.md`, `bot.json` ve tüm Bot Home dosyalarını korur).
- **5 Kademeli İnceleme Kapsamı ve Canlı Önizleme**: **Oto** (varsayılan), **Commit yok**, **Dal**, **Son commit** veya **Tüm depo** (`Full repo`) seçin; çözümlenen kapsamı ve düzeltici önizlemesini anında görün. **Oto** temiz `main` dalında `HEAD~1..HEAD` seçer; **Full repo** hem Git hem Git dışı klasörlerde `.gitignore`, bağımlılıklar, derleme önbellekleri ve ikili dosyaları otomatik atlayarak tüm kaynağı denetler.
- **Orca İçi Yerleşik Markdown Rapor Okuyucu**: **Özet**, **Raporlar** veya tamamlanan bir inceleyici satırına tıklayarak `review-summary.md`, ajan raporları, düzeltme özetleri ve `HISTORY.md` dosyalarını panel içinde sekmeler ve tıklanabilir `file:line` bağlantılarıyla okuyun.
- **Öğe Bazlı Bulgu Defteri (`findings-ledger.json`), Kararlı `RD-NNN` Kimlikleri ve Panelde Triyaj**: yapılandırılmış `reviewdock-findings` JSON bloğunu (isteğe bağlı `evidence` ve Markdown yedekli) ayrıştırır, `<reportDir>/findings-ledger.json` ve eşzamanlı `<reportDir>/prepare-triage.mjs` betiğiyle turlar arası kararlı kimlikler (`RD-001`, …) atar, kanıtsız engelleyicileri **Kanıt yok** olarak işaretler, üç dikey durumu (`validity`, `disposition`, `verification`) ile konsensüs rozetini (`2x`) izler; `file:line` satırına atlamanın yanında her bulgu için **Düzelt / Reddet / Riski kabul et** (isteğe bağlı gerekçeyle) kararını anında kaydeder.
- **İsteğe Bağlı Lead Reviewer Tam Kürasyon Kapısı ve Kompakt Canlı Rol Akış Şeması**: Seçili herhangi bir inceleyici kartında (`codex__2` gibi ek yuvalar dahil) tek bir isteğe bağlı **Lead Reviewer** (`★ Lead`, 3 katmanlı miras ile worktree başına kaydedilir; seçim kaldırıldığında/silindiğinde otomatik temizlenir; tek inceleyicide otomatik atlanır) belirleyin ve panelde anlık güncellenen ultra kompakt akış şeridini (`İnceleyiciler → [★ Lead →] Düzeltme / Salt okunur`) görün. Lead, 1. Tur bağımsız incelemeye (katı O8 yalıtımı) ve çapraz incelemeye katılır; ardından **tamamen salt okunur kürasyon ve nihai onay** adımı yürütür (canlı oturumu yeniden kullanarak, kapandıysa model ve hook'ları koruyarak yedek başlatma ile): yinelenen/belirti bulguları kanonik kök nedende **yeniden birleştirir** (`merged`/`mergedInto`, kaynak aktarımı ve döngü/hedef fail-closed doğrulaması ile), yürütme önceliğini **yeniden sıralar** (`#1`, `#2`, … kayıt defteri, özet, panel ve düzeltme kuyruklarında), gerçek kaynak kodla **doğrular** (2. turdan itibaren `git diff` / `fix-*.patch` üzerindeki makul olmayan düzenlemeleri de denetler), önem derecesini **yeniden değerlendirir** (`originalSeverity` korunarak hem yükseltme hem düşürme), yanlış pozitiflerin yanı sıra makul olmayan, aşırı mühendislik veya kapsam dışı önerileri **eler** (`rejectionCategory`) ve eksik/bozuk onayda fail-closed olarak `INCOMPLETE` kalır; Mimari modda önceliklendirilmiş **Lead Onaylı Nihai Mimari İyileştirme Önerisi** ile açık bir **Reddedilen / Elenen Öneriler** bölümü üretir.
- **Aynı Araçta Çok Modelli Paralel İnceleme Yuvaları (`+` Kopyaları)**: Herhangi bir ajan kartındaki `+` düğmesine tıklayarak çalışma alanına özgü ek yuvalar (`<agent>__2`, araç başına en fazla 4 örnek / toplam 12 ek yuva) oluşturun — örneğin **Antigravity** üzerinde **Claude Opus** ile **Gemini**'yi bağımsız model/düzey/hız, ayrı raporlar (`<slotId>-review.md`) ve modeller arası `2x` konsensüs ile paralel çalıştırın. Farklı modellerdeki birden fazla Devin yuvası `DEVIN_MODEL` çakışmasını önlemek için otomatik olarak sıralı başlatılır.
- **8 Yapay Zeka Ajanı, Canlı Yerel Katalog Keşfi (`z1:` Zstd + Devin Yedeği)**: **Codex**, **Devin** (Fusion olmadan 3 aşamalı seçici, isteğe bağlı `DEVIN_MODEL` kancası, Devin Desktop önbelleği ve `orca-cache` yedeği), **Antigravity**, **Cursor**, **Claude**, **Pi**, **MiMo Code** ve **OpenCode** desteği; macOS, Linux ve Windows'ta yeni Orca `agent-model-catalog.db` `z1:` Zstd sıkıştırılmış satırlarını şeffaf biçimde çözer.
- **İngilizce Taban, Orca'nın 11 Dilini İzler**: varsayılan olarak İngilizce çalışır ve Orca'nın `uiLanguage` (`en`, `zh`, `zh-Hant`, `ko`, `ja`, `es`, `fr`, `pt`, `ru`, `tr`, `de`) ayarına göre paneli, durum çubuğunu, komutları ve oluşturulan rapor dilini otomatik uyarlar (`REVIEWDOCK_UI_LOCALE` ile sabitlenebilir).
- **Deterministik Kalite Kapısı, Doğrulama, Kapsam ve Tek Tıkla Onay**: `maxRounds` (`1–5` panelde; kayıtlı `20`'ye kadar değerler geçerli kalır) ve **Yalnızca Düşük notları otomatik geç** (her turda geçerli) bağımsız ayarlanır. Çözülmemiş **Medium / High** bulgular her zaman engeller; ayrıştırılamayan raporlar ve 2. turdan itibaren zorunlu `reviewdock-verification` bloğunu atlayan raporlar `INCOMPLETE` (`unparsedReport` / `missingVerification`, yakınsama kesicisini yanlış tetiklemeden) olarak fail-closed kapanır; **Full repo** incelemeleri `reviewdock-coverage` izler ve eksik kapsamı `PASS_WITH_NOTES` ile sınırlar; reddedilen (`skipped`) veya tartışmalı engelleyiciler **Onayla ve Geç** çubuğuyla `NEEDS_SIGN_OFF` durumuna geçer (geri çekme doğrulanmış kanıt gerektirir); kullanıcı triyajı gerekçeleri koruyarak `PASS_WITH_NOTES` üretir; regresyon özetleri `n / N` ilerlemesini, inceleyici başına bildirilen/benzersiz onaylı sayıları ve tek inceleyici uyarısını gösterir (`review-summary.md` nihai kararın tek kaynağıdır).
- **Manuel Devam — Yazılabilir `+1` Düzeltme ve Yeniden İnceleme İLE Sahip Notlu Salt Okunur Sonraki Tur (Her İki Mod)**:
  - **Yazılabilir otomatik düzeltme (`autoFix = true`, Kod ve Mimari)**: ReviewDock `maxRounds` sınırında sert durmayı sürdürür. Yazılabilir otomatik düzeltme açık bir çalıştırma tamamlandığında veya duraklatıldığında hâlâ eyleme geçirilebilir **High / Medium** engelleyiciler varsa (kullanıcı triyajı ve Lead kürasyonuna saygılı; `bot-home-readonly` dışında), **Düzelt ve tekrar incele +1** (`cr.continueFixAndReReview`) düğmesi `~/.orca/cr-models.json` dosyasına dokunmadan yalnızca **bu çalıştırmanın** `run-meta.json` içindeki `maxRounds` sınırını `+1` uzatır, `runDir`, `findings-ledger.json` (`RD-NNN`, kullanıcı kararları, Lead kürasyonu) ve LIFO geri alma için `fix-*.patch` dosyalarını korur, `round-<N+1>/` içinde tek bir döngü çalıştırıp yeniden durur.
  - **Salt okunur duraklama ve manuel sonraki tur (`autoFix = false`, Kod ve Mimari)**: Tur `r` hiçbir dosya değiştirilmeden salt okunur bittiğinde ReviewDock incelemeniz için duraklar ve kompakt bir isteğe bağlı **sahip notu alanı** + **Tur `r+1`'e devam et** (`cr.continueNextRound`) düğmesi gösterir. `~/.orca/cr-models.json` dosyasına asla dokunmaz, isteğe bağlı notu (`<= 16 KiB`) güvenli biçimde `round-<r+1>/owner-notes.md` (`0o600`, asla kabuk komutuna gömülmez) olarak kaydeder, çalışma alanını yeniden anlık görüntüler (duraklama sırasındaki manuel düzenlemeleri yakalar), `findings-ledger.json` (`RD-NNN` ve kullanıcı kararları) kaydını korur ve Tur `r+1`'i salt okunur çalıştırıp tekrar duraklar (tekrarlanabilir `R1 → R2 → R3 → …`).
- **Yalnızca Eksik İnceleyicileri Yeniden Dene ve Atlayarak Sonuçlandır**: Bir tur `INCOMPLETE` veya `STOPPED` ile bittiğinde **Eksikleri yeniden dene (n)** aynı turun geçerli raporlarını (`proposal-brief.md`, 2. tur yakınsama bağlamı, özgün süreler ve triyaj kararlarınızla birlikte) yeni ve değişmez bir çalıştırmaya kopyalar ve **yalnızca** başarısız, eksik, ayrıştırılamayan, doğrulaması eksik veya modeli değişen inceleyicileri yeniden başlatır — ikincil **Tümünü yeniden dene** düğmesi, **Korundu** etiketleri, kod değiştiğinde otomatik tam yeniden çalıştırma yedeği ve başarısız inceleyicilerin işaretini kaldırdığınızda oturum açmadan **Geçerlileri sonuçlandır** desteği sunar.
- **Birleşik Tek Turlu Mimari Modeli (`1 Tur = Bağımsız + Eşler Arası Çapraz İnceleme + Lead`)**: Her inceleyici aynı birleşik ölçüt altında bağımsız ve eksiksiz bir mimari inceleme yapar (yuva bazlı lens bölünmesi yoktur). **TEK bir Tur `r`** içinde çok inceleyicili Mimari çalıştırmaları **alt aşama `r.1` paralel bağımsız inceleme** (sıkı O8 yalıtımı) → **alt aşama `r.2` tur içi paralel eşler arası çapraz inceleme** (`<slotId>-cross-review.md`, eşlerin `r.1` raporlarını `r.2` içi O8 yalıtımıyla okuyarak ve canlı oturumları yeniden kullanarak — asla 2. Turu tüketmez!) → **alt aşama `r.3` Lead kürasyon ve kararı** (Lead ayarlıysa; tek inceleyici `r.2`/`r.3` atlar) adımlarını yürütür. `autoFix = true` olduğunda onaylanan değişiklikler (kod/belge veya öneri revizyonu) uygulanır ve Tur `r+1` (tam `bağımsız + çapraz + Lead`) bunları `maxRounds` sınırına kadar doğrular; `autoFix = false` olduğunda Tur `r` sonrası inceleme ve isteğe bağlı manuel devam için temizce duraklar (eski v1.6.2 kayıtları %100 okunabilir kalır).
- **Ayrılmış Otomatik Düzeltme ve İnceleyici Kontrolleri, Canlı Önizleme, Pinpon Korumaları ve Rol Adlı Yama Geri Alma**:
  - **Otomatik düzelt ve yeniden incele** (yeni kurulumda varsayılan **açık**; açıkça `false` olan mevcut yapılandırmalar geçişte salt okunur kalır): Git çalışma alanında **yalnızca yeniden kullanılan mevcut sohbetin** minimal düzeltmeler yapmasına izin verir, arka plan inceleyicileri salt okunur kalır. Yeniden kullanılabilir sohbet yoksa veya klasör Git değilse temizce salt okunura düşer (inceleyiciler asla sessizce kod düzenlemez) ve hemen altta canlı düzeltici önizlemesi gösterir.
  - Alt anahtar **İnceleyici düzeltmesine izin ver** (varsayılan **kapalı**; ana anahtar kapalıyken kayıtlı durumunu koruyarak devre dışı kalır): `>= 2` inceleyicide önce paralel salt okunur denetim yapar, ardından yalnızca onaylanmış High/Medium engelleyici bildiren inceleyicileri kesinlikle **sıralı** olarak çalıştırır (ortak bulgular yalnızca ilk önerene aittir; her yuva kendi yalıtılmış `fix-reviewer-<slotId>.patch` dosyasını kaydeder) ve 2.+ tur regresyon doğrulamasına geçer; tek inceleyicide doğrudan öz düzeltmeye izin verir ve **“Düzeltme bağımsız olarak yeniden doğrulanmadı”** uyarısını gösterir.
  - Asla otomatik `git commit`, `push` veya dal değişimi yapmaz. Yalnızca nesnel **High / Medium** bulgular düzeltmeyi tetikler; 2. turdan itibaren sıkı gerileme kontrolü ve salınım/yakınsamama kesicisi (`Duraklatıldı · karar`) uygulanır; **Geri al / Yeniden uygula** rol adlı yama anlık görüntülerini (`fix-origin.patch` / `fix-reviewer-<agent>.patch`, eski `fix-<agent>.patch` uyumlu) kullanır.
- **Anında Durdurma Yakınsaması, İşçi Serbest Bırakma ve Sıkı Yerel Oturum Temizliği**: **Durdur**, `orca orchestration worker-stop` + `worker-release` (odaktaki terminal koordinatörleri için ek `--interrupt`) zincirini çalıştırır, sınırlı sürede yakınsar, Geri al için kısmi yamaları yakalar ve kesilen raporların asla yanlışlıkla `PASS` yerine daima `STOPPED` ile bitmesini garanti eder. **Alt incelemeleri bitince otomatik kapat** açıkken (varsayılan), tamamlanan işçiler serbest bırakılır ve yalnızca işçiye özgü çok faktörlü parmak izleriyle (`spec-<agent>.md`, `taskId` veya koordinatör dışı UUID) temizlenir — **Devin** geçici inceleme oturumlarını siler (`rm --force`), **Codex** yalnızca kurtarılabilir arşivleme yapar (`codex archive <uuid>`) ve koordinatör/kullanıcı sohbetleri koşulsuz korunur. Kapatıldığında `--keep-open` iletilir ve tüm temizlik atlanır.
- **Özlü Kalıcı Özet Arşivi**: bağlamı kaybetmemek için `~/.orca/cr-reports/` altında `review-summary.md`, `LATEST-SUMMARY.md` ve 50 çalıştırmalık `HISTORY.md` dosyalarını (Git çalışma ağacını kirletmeden) saklar.
- **Yerel Arayüz & Güvenlik**: Orca açık/koyu `--orca-*` belirteçleri, sürükle-bırak ve klavye sıralaması (`↑`/`↓`/`←`/`→`), sıkı yerel çalışma alanı yalıtımı, idempotent takip ve `.lock` + SHA-256 ile fail-closed `~/.orca/cr-models.json` kaydı. Sıfır CDN, sıfır telemetri, sıfır proxy.

## Ekran Görüntüleri

<p align="center">
  <img src="../assets/screenshot-dark.png" alt="ReviewDock Koyu Tema" width="49%" />
  <img src="../assets/screenshot-light.png" alt="ReviewDock Açık Tema" width="49%" />
</p>

## Desteklenen Ajanlar ve Başlatma

| Ajan | Doğrudan Kanal | Model | Akıl Yürütme | Hız | Notlar |
| --- | --- | :---: | :---: | :---: | --- |
| **Codex** | `orca orchestration` / `agent launch` | ✅ | ✅ | Terminal CLI (`serviceTier`) | Yerel Orca kataloğundan bulunur; Fast seçildiğinde Terminal CLI başlatmalarına `agent.launch.before` ile `-c service_tier=priority` enjekte edilir (yerel Chat istemci ayarını izler) |
| **Devin** | `orca orchestration` / `agent launch` | ✅ | Model ID ile | ✅ | `agent.launch.before` kancasıyla `DEVIN_MODEL` değişkenini otomatik ayarlar |
| **Antigravity** | `orca orchestration` / `agent launch` | ✅ | ✅ | ✅ | Yerel Orca kataloğundan keşfedilir |
| **Claude** | `orca orchestration` / `agent launch` | ✅ | ✅ | Varyant ID | Bağımsız hızlı mod istemci ayarını izler |
| **Cursor** | `orca orchestration` / `agent launch` | ✅ | — | ✅ | `auto` ve açık model ID desteği |
| **Pi** | `orca orchestration` / `agent launch` | ✅ | ✅ | ✅ | Düzeyi `--thinking` parametresine eşler |
| **OpenCode** | `orca orchestration` / `agent launch` | ✅ | — | ✅ | `default` veya açık model ID |
| **MiMo Code** | `orca orchestration` / `agent launch` | — | — | — | Model ve hız istemci ayarını izler |

## Komutlar ve İsteğe Bağlı `/cr` Becerisi

Orca Komut Paleti'nde **ReviewDock** arayın:
- `ReviewDock: Toggle Panel` — kenar çubuğu panelini aç/kapat
- `ReviewDock: Start Workspace Review` — odaklanılan çalışma alanında salt okunur inceleme başlat
- `ReviewDock: Refresh Model Catalog` — yerel önbellekleri ve dili yenile

İsteğe bağlı `/cr` becerisini tek satırda kurun (repoyu klonlamadan):
```bash
mkdir -p ~/.agents/skills/cr
curl -fsSL https://raw.githubusercontent.com/etheranl/reviewdock/v1.6.2/skills/cr/SKILL.md -o ~/.agents/skills/cr/SKILL.md
```

## Yapılandırma ve Yollar

| Yol / Değişken | Amaç |
| --- | --- |
| `~/.orca/cr-models.json` | Kalıcı yapılandırma (genel varsayılanlar, worktree başına `leadReviewer`, `extraSlots` ve bağımsız odaklı `workspaceProfiles`, modeller/düzeyler/hızlar, ön ayarlar, düzen ve tur/düzeltme politikası). |
| `~/.orca/cr-reports/<project>/<runId>/` | Her çalıştırmaya özel dizin (`run-meta.json`, bulgu defteri `findings-ledger.json`, eşzamanlı betik `prepare-triage.mjs`, `spec-<slotId>.md`, `<slotId>-review.md`, `review-summary.md` ve rol adlı geri alma yamaları `fix-origin.patch` / `fix-reviewer-<slotId>.patch`, eski `fix-<agent>.patch` uyumlu). |
| `~/.orca/cr-reports/<project>/HISTORY.md` | `LATEST-SUMMARY.md` yanında 50 çalıştırmalık idempotent inceleme defteri (Git deponuzu asla değiştirmez). |
| `REVIEWDOCK_UI_LOCALE` | Sabit dil belirlemek için isteğe bağlı ortam değişkeni (ör. `tr`, `en`, `zh`, `ja`). |

## İzinler ve Gizlilik

ReviewDock bir Orca `trusted-worker` eklentisi olarak çalışır ve `orca-plugin.json` içinde beş izin beyan eder:
- `workspace:read` — odaklanılan çalışma alanının kimliğini ve yerel çalışma alanları listesini okuyarak incelemenin tam olarak hedef projeye yönlenmesini sağlar.
- `workspace:write` — durum çubuğu öğesine tıklandığında Orca sağ kenar çubuğunu açıp kapatır ve düzenleyicide inceleme bulgusuna atlama gibi arayüz işlemlerini gerçekleştirir.
- `agent:read` — mevcut sohbetinizi yeniden kullanmak ve inceleme ilerleyişini izlemek için çalışma alanındaki etkin ajan/sohbet durumlarını sorgular.
- `agent:launch` — koordinatör oturumlarını veya inceleyici ajanları Orca'nın yerel mekanizmasıyla başlatır.
- `terminal:send` — yeniden kullanılabilir çalışan ajan terminallerine veya sohbetlerine inceleme talimatları ve durdurma sinyalleri iletir.

### Alt inceleme oturumlarını otomatik kapatma (varsayılan açık)
- Etkinleştirildiğinde ReviewDock tamamlanan alt inceleyici çalışanları serbest bırakır, eşleşen ReviewDock Devin CLI alt inceleme oturumlarını **kalıcı olarak siler** (`devin rm --force`) ve eşleşen Codex alt inceleme oturumlarını geri alınabilir şekilde **arşivler** (`codex archive`, asla `delete` çağırmaz).
- Yalnızca ReviewDock tarafından başlatılan alt inceleyicilerle eşleşmek için (kesinlikle çalışana özgü parmak izleriyle: `spec-<slotId>.md`, `taskId` ve çalışan oturum UUID'si; düz rapor dizinleri veya rapor yolları eşleştirilmez) eklenti **yerel olarak salt okunur** biçimde Devin'in `sessions.db` (sohbet metni) dosyasını ve `~/.codex/sessions` altındaki Codex rollout dosyalarını okur. Hiçbir veri dışarı yüklenmez; koordinatör sohbeti ve ilgisiz kullanıcı oturumları her zaman korunur. Anahtarı kapatmak `--keep-open` iletir ve tüm yerel temizliği atlar.

### Yerel salt okunur önbellekler ve durum dosyaları
- Model seçici ve çoklu sohbet odak ayrımı için ReviewDock yerel olarak salt okunur biçimde Orca'nın `agent-model-catalog.db` dosyasını, Orca'nın `profile-state.db` dosyasını (SQLite `json_extract` ile yalnızca `uiLanguage` ayarını ve çoklu sohbet odağı için gereken `workspaceSession` etkin sekme alanlarını çıkararak), Devin Desktop'un `acp-messages` üst verilerini ve Desktop önbelleği yoksa yerel `devin models list` CLI çıktısını okur. Gizli dış ağ isteği, telemetri veya proxy değişikliği yoktur.

### Başlatma kancaları (`agent.launch.before`: `DEVIN_MODEL` ve Codex `-c service_tier`)
- **Codex `Fast` (`serviceTier`) terminal kancası**: `serviceTier` destekleyen bir modelde Codex yuvası için **Fast** (varsayılan kapalı) seçildiğinde ReviewDock, **yalnızca ilgili çalışma alanında etkin bir ReviewDock incelemesi çalışırken** Codex CLI komutuna `-c service_tier=priority` (veya modelin bildirdiği düzeyi) enjekte eder. ReviewDock dışındaki normal Codex başlatmalarına veya `~/.codex/config.toml` dosyasına asla dokunmaz ve yalnızca **Terminal CLI** başlatmalarında geçerlidir (Orca yerel Chat oturumları `agent.launch.before` kancasını tetiklemez).
- **Devin `DEVIN_MODEL` — Yeni terminallere uygula kapalı (varsayılan, `devinLaunchHook: false`)**: ReviewDock, kendi başlattığı Devin incelemeleri ve **ilgili çalışma alanında etkin bir Devin incelemesi çalışırken yapılan Devin başlatmaları** için seçili `DEVIN_MODEL` değerini enjekte eder (Orca `devin acp` başlattığında istemler daha sonra ACP üzerinden gönderildiğinden tek başına komut satırıyla ayırt edilemez). Açıkça `--model` geçen veya ilgisiz bir spec yoluna işaret eden başlatmalara dokunulmaz.
- **Devin `DEVIN_MODEL` — Yeni terminallere uygula açık (`devinLaunchHook: true`)**: o çalışma alanında açıkça `--model` geçmeyen tüm resmi `devin` başlatmalarında `DEVIN_MODEL` tanımlar; genel ajan yapılandırmalarını değiştirmez veya proxy enjekte etmez. **Kullanımdan kaldırıldı**: bu anahtar gelecek sürümde kaldırılacak; zaten açık olan yapılandırmalar o zamana kadar çalışmaya devam eder.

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
