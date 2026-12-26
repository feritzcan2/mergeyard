# MergeYard • Mimari karar ve kurulum planı

**Durum** — Tasarım önerisi, 26 Aralık 2026. Referans sürüm `9a9cacd`. Claude Fable’ın bağımsız incelemesi koşullu devam yönünde. Bu belge önerilen davranışı tarif eder. Uygulama, performans ve dağıtım henüz doğrulanmadı.

## 1. Ürün kararı

Kullanıcı Mac’te tek uygulama indirir, kendi reposuyla bir PR incelemesi dener ve Linux sunucusunda projeyi bağımsız olarak kurabilir. Sunucuda ekip tarayıcıdan çalışır. İki ortamda da aynı React ekranları aynı MergeYard motoruna bağlanır. Linux sunucusu Mac kapalıyken de çalışır.

**İlk sürüm için önerim** yeni bir MergeYard deposu, tek Rust motoru, tek React uygulaması ve iki dağıtım paketi. Mac uygulaması motorun yaşam döngüsünden bağımsızdır. İlk üretim hedefi KVM erişimi olan bir Linux makinesidir. KVM’siz VPS mevcutsa bu makineye HTTPS erişimi sağlayabilir. Mac ve Linux arasında canlı çift yönlü senkronizasyon kapsam dışıdır.

| Kullanım | Kullanıcı ne açar? | İşler nerede çalışır? | Kapanınca ne olur? |
|---|---|---|---|
| Mac’te yerel deneme | İmzalı DMG’den MergeYard.app | Oturumdaki MergeYard servisi ve gerektiğinde Lima VM | Pencere veya arayüz kapansa da servis devam eder. Uyku sırasında ilerleme garantisi yoktur. |
| Linux’ta ekip | HTTPS dashboard | systemd servisi ve aynı makinede Lima VM | Tarayıcı kapansa da çalışma sürer. |
| Mac’ten ekip sunucusu | Kayıtlı sunucu bağlantısı sistem tarayıcısında açılır | Linux | Yerel proje veya ikinci worker oluşturulmaz. |
| Sanallaştırmasız makine | Dashboard ve API üzerinden inceleme | Yalnız uygun salt okunur işler | Komut gerektiren adım engellenir. Ekran eksik koşulu ve çözümü açıklar. |

### Kullanıcının ilk beş dakikası

1. **Bu Mac’te dene** veya **Takım sunucusunu aç** seçilir. Sunucu bağlantısı seçildiyse yerel motor ve VM başlatılmaz.
2. Yerel denemede motor ve GitHub bağlantısı kontrol edilir. Kullanıcı Claude Code veya Codex üzerinden aboneliğiyle giriş yapabilir (P23). İlk PR, sabit bir commit üzerinden salt okunur incelenebilir.
3. **Run trial** seçilince Runs satırı hemen oluşur. Komut gerekiyorsa CPU, RAM, disk, ilk indirme ve erişim gereksinimleri gösterilir. Kullanıcı **Create Runner** ile kurulumu başlatır.
4. İlk kurulum sırasında sunucu, paket kaynağı ve gerçek proje doğrulaması ayrı satırlarda izlenir. Başarısız adım doğrudan ilgili ayara bağlanır. İlk indirme ve büyük projelerin derlenmesi için beş dakika garantisi verilmez.

### Ürün adı ve teknik kimlikler

Ürünün tek adı **MergeYard**. Arayüz, kurulum, bildirimler, loglar, yardım belgeleri ve entegrasyonların yeni ürettiği metinler bu adı kullanır. Önerilen depo adı `mergeyard`, Mac uygulaması `MergeYard.app`, Linux servisi `mergeyard.service`, paket kapsamı `@mergeyard/`, ortam değişkeni öneki `MERGEYARD_` ve istemci tipi `MergeYardClient` olur.

Yeni kurulum bağımsız veri dizini kullanır. Eski ürün yalnız davranış testleri için referanstır.

## 2. Süreçler ve kod paylaşımı

```text
Mac                                          Linux
MergeYard.app / Tauri 2                          Tarayıcı
  └─ sınırlı yerel WebView                     └─ HTTPS / reverse proxy
          │                                             │
          └──────── aynı React + MergeYardClient ───────────┘
                          │ HTTP / SSE
              mergeyard serve  (Axum + Tokio)
              ├─ kimlik, politika ve uygulama komutları
              ├─ workflow kararı, kuyruk ve dış etkiler
              ├─ SQLite + log dosyaları + gizli bilgi deposu
              ├─ GitHub / Slack / gözlem araçları / model adaptörleri
              └─ Lima → proje VM’si → iş başına worktree → build ve test
```

Şema iki ayrı kurulumu gösterir. Her kurulumda tek etkin motor kendi verisini yönetir. Arayüz dosyaları motorun içine gömülür. Böylece arayüz daima kendisini sunan API ile sürümlenir. Mac kabuğu yalnızca pencere, menü, güvenli eşleşme, servis denetimi ve güncelleme işlerini üstlenir.

**Neden ayrı süreç?** Tauri penceresinin çökmesi bir PR incelemesini sonlandırmamalı. macOS’ta kullanıcıya ait LaunchAgent, Linux’ta systemd aynı motoru yönetir. Arka planda çalışma ilk yerel kullanımda açıklanır. Menüde “Pencereyi kapat”, “Arayüzden çık” ve “İşler bitince servisi durdur” farklı işlemlerdir. Zorla kapanış sonrası kurtarma birimi tek yürütme denemesidir.

**Dağıtım sınırı** — Ayrı Companion, Steward, genel Desktop Core, kullanıcıya kurdurulan CLI, Redis, broker veya ikinci bir runner servisi planlanmıyor. İlk admin eşleştirme, yedekleme, geri yükleme ve tanılama sunucu ikilisinin bakım komutları olur. Veri değiştiren bakım işi çalışan servise başvurur veya kapalı veritabanı üzerinde özel kilit alır.

### Önerilen yeni depo

```text
apps/server/           HTTP, olay akışı, servis başlangıcı, bakım
apps/macos/            Tauri kabuğu ve LaunchAgent yönetimi
ui/                    ortak React + TypeScript, ekranlar, tasarım sistemi
contracts/             sürümlü şemalar ve üretilen istemci
crates/domain/         deterministik workflow, yetki ve durum kuralları
crates/application/    komutlar, görev seçimi, uzlaştırma, dış etkiler
crates/storage/        SQLite, dosya arşivi, şema geçişleri
crates/integrations/   GitHub, Slack, provider ve servis adaptörleri
crates/runner/         Lima yaşam döngüsü, kapasite, kurulum, araçlar
crates/platform/       işletim sistemi, süreçler ve gizli bilgiler
crates/gitio/          güvenli Git işlemleri
tests/scenarios/       eski ve yeni sürüme uygulanan davranış testleri
packaging/             macOS imzalama ve Linux kurulum paketleri
```

Bağımlılıklar dış adaptörlerden uygulama katmanına, oradan domain’e gider. Domain ağ, SQL, WebView veya sağlayıcı SDK’sı bilmez. Kalıcı değişiklikler tek uygulama komut yolundan geçer. İşletim sistemi çağrıları platform, Git işlemleri gitio sınırında kalır. Yeni sözleşmeden TypeScript istemcisi ve doğrulayıcılar üretilir. Üretilen dosyalar elle düzenlenmez.

**Temiz başlangıç** — Eski ürün davranış referansıdır. Her özellik için önce girdiler, görünen durum ve dış etkiler kaydedilir. Eski modüller topluca taşınmaz. Fable’ın saf modülleri testleriyle alma önerisini varsayılan yapmıyorum. Git ve paket erişimi gibi alanlarda eski hata örneklerini yeni kabul testlerine dönüştürüyoruz. Açık istisna kararı olmadan kaynak kod kopyalanmaz.

## 3. İstemci, kimlik ve canlı bağlantı

- Mac’te motor yalnız loopback’e bağlanır. Kurulum başına port tercih edilir. Port doluysa kabuk, kullanıcıya özel izinli Unix soketi üzerinden çalışan servisin kimliğini ve yeni adresini doğrular. Kalıcı tercihler sunucuda tutulur. Başka bir sürecin açtığı porta otomatik güvenilmez.
- Kabuk eşleşme sırrını yerel kanaldan alır ve doğrulanmış pencereye tek kullanımlık POST ile iletir. Sır URL’ye, loga veya localStorage’a girmez. Sunucu kısa ömürlü HttpOnly ve SameSite=Strict oturumu üretir. Linux’ta HTTPS ve Secure çerez zorunludur. Host ve Origin izin listesi, değişikliklerde CSRF denetimi ve kısıtlı CSP uygulanır. Yerel kullanıcının ele geçirilmesi bu sınırın dışında kalır.
- [Tauri localhost uyarısı](https://v2.tauri.app/plugin/localhost/) nedeniyle loopback sayfasına [native komut izni](https://v2.tauri.app/security/capabilities/) verilmez. Eklentiyle genel amaçlı dosya sunucusu açılmaz. Pencere yalnız doğrulanmış uygulama adresine gider. Harici bağlantılar güvenli URL denetiminden sonra tarayıcıya açılır. Eşleşme prototipi güvenlik testlerini geçmezse yerel soket üzerinden dar bir istemci adaptörü kullanılır.
- Linux’ta ilk admin için servis konsolundan süreli tek kullanımlık kod alınır. Cihaz bazlı oturum iptali, son admin kurtarma ve erişim denetim kayıtları bulunur. Üye, izleyici ve yönetici yetkileri eski davranış envanteriyle eşlenir. Bilinmeyen rol yetki yükseltmez.
- Önerilen komutlar `POST /api/v1/trials`, `POST /api/v1/runs/{id}/cancel`, `POST /api/v1/problems/{id}/retry`. Değişiklik istekleri tekrar anahtarı taşır. Aynı anahtar ve başka içerik çakışma döndürür. Ayar değişiklikleri beklenen sürümle yapılır.
- `GET /api/v1/snapshot` görünümü ve olay numarasını aynı okuma işleminden döndürür. `GET /api/v1/events` tek SSE akışında yetkili değişiklikleri taşır. Sekmeler destek varsa tek bağlantı paylaşır. Eski cursor için yeni snapshot alınır. Arayüz tekrarları olay numarasıyla eler. Yetki iptalinde açık bağlantılar da kesilir.
- Loglar sayfalı alınır. Canlı terminal gerekirse oturum ve run’a bağlı, kısa ömürlü tek kullanımlık bilet ilk WebSocket mesajında doğrulanır. Kimlik doğrulanana dek veri gönderilmez. Varsayılan izleme salt okunurdur.

## 4. Kalıcı durum ve iş akışı

Tek düğüm için yerel diskte [SQLite WAL](https://sqlite.org/wal.html) ve ayrı yazıcı iş parçacığı yeterli başlangıçtır. Ağ paylaşımında DB açılmaz. Kritik işlemlerde `synchronous=FULL`, kontrollü checkpoint ve disk doluluk sınırı kullanılır. Ağ çağrısı boyunca SQL işlemi açık tutulmaz. Log ve artifact dosyaları proje kotasıyla saklanır. SQLite bunların konumunu, erişim kapsamını ve bütünlük özetini tutar.

| Kayıt | Değişmez kural |
|---|---|
| Project, Member, AgentProfile, Connection | Proje sınırı ve rol her okumada ve komutta doğrulanır. Sırlar yalnız referans olarak saklanır. |
| WorkflowVersion, Step, Edge | Yayınlanan sürüm değişmez. Düzenleme yeni sürüm oluşturur. |
| Change, Request, Approval | Kaynak kimliği, head ve base, Slack thread’i, onaylayan kişi ve kapsam saklanır. |
| Run, Attempt, RunnerReservation | Run kullanıcı niyetidir. Her yeniden çalıştırma ayrı attempt, bütçe ve çalışma dizini alır. |
| Inbox, Job, Event, Effect | Kaynak olayı tekilleşir. İş, görünür olay ve beklenen dış yazım işlem içinde kaydedilir. |
| Problem, Evidence, Audit | Sorun tekrarı sayılır. Kanıt, çözüm ve operatör kararı geçmişte kalır. |

### Run trial tıklandığında

1. Yetki ve girdi doğrulanır. Yetkisiz istek reddedilir. Geçerli istek için run, sürüm, commit, politika, hazırlık işi ve görünür kayıt tek transaction’da yazılır. Sunucu run kimliğiyle yanıt verir. VM açılması beklenmez.
2. Bağlantı ve kapasite kontrolü yapılır. Eksik New Relic erişimi doğrudan **Blocked** ve Problem üretir. Bellek yetersizse **Queued** altında gereken ve kullanılabilir kapasite görünür.
3. Hazırlık, çalıştırma ve doğrulama aşamalarında son ilerleme zamanı, bekleme nedeni ve iptal seçeneği gösterilir. Kullanıcı **No**, **Not yet**, teknik hata ve kesintiyi ayırabilir. Teknik hata başarısız iş kararı olarak Fix adımına gitmez.
4. Trial sonucu kendi kaydına yazılır. Değişikliği ilerletmez, başarı sayaçlarını artırmaz, PR veya Slack’e yazmaz. Bu kural merkezi etki kapısında ve kimlik dağıtımında uygulanır. Trial yazma token’ı alamaz. Komutlu denemede ayrı geçici veri alanı ve izinli ağ hedefleri gerekir. Bu sınır sağlanamazsa ilgili deneme engellenir.
5. Gerçek işte karar sürümü sabitlenmiş workflow üzerinden hesaplanır. Yayın öncesi head, base, aktif politika ve onay tekrar kontrol edilir. Değişmiş kapsam yeniden değerlendirilir. Daha önce yayınlanmış bir sonuç geçmişten silinmez.

**Kurtarma** — Başlangıçta önceki servis nesline ait çalışan denemeler bulunur. Guest’te kalan süreç ve dosyalar doğrulanıp temizlenmeden slot yeniden açılmaz. Dış yazım belirsizse uzlaştırma tamamlanmadan otomatik tekrar yapılmaz. Önerilen başlangıç bütçesi geçici altyapı hatasına bir otomatik tekrar, yapılandırma hatasına sıfırdır. Workflow’daki Fix attempts bundan bağımsızdır. İptal yeni etki üretimini durdurur, başlamış yazımın sonucunu ayrıca doğrular.

## 5. GitHub, Slack ve dış yazımlar

GitHub için her kurulumda düzenli sorgulama ve kalıcı ilerleme kaydı kullanılır. Webhook varsa yalnızca daha erken tarama başlatır. Tekrarlanan, sırası değişen veya kaçırılan teslimatlar aynı karara ulaşmalı. Slack için dışarıya açılan bağlantıyla olay alma seçeneği ve kurulu uygulamanın izinleri ilk prototipte doğrulanır. Geçmiş mesajların tamamının geri alınabildiği varsayılmaz.

Her dış işlem için sabit bir mantıksal kimlik üretilir. Bu kimlik proje, hedef, değişiklik sürümü, adım ve niyet bileşimidir. Teknik tekrarlar aynı kimliği kullanır. Yayıncı gönderim öncesi kaydı işaretler, sonra uzak kimliği saklar. Çökme bu iki işlem arasında olursa uzak durumu okur. Yerel kilit uzaktaki serviste tek yazım garantisi sağlamaz.

| Etki | Uzakta aranacak kanıt | Belirsiz kaldığında |
|---|---|---|
| PR yorumu | Bot kimliği, PR ve gövdede değişmez işlem işareti | Eşleşme varsa kayda bağla. Okuma eksikse beklet. |
| Review veya onay | PR, bot, hedef commit, karar ve destekleniyorsa işlem işareti | Yalnız commit aynı diye başarılı sayma. Kesin eşleşme yoksa insan kararı iste. |
| Check run | Uygulama kimliği, SHA, ad ve external_id | Bulunan kaydı güncelle. Birden çok eşleşmede dur. |
| Fix branch ve PR | Ayrılmış branch, beklenen ref, hedef base, PR işareti | Beklenmedik ref üzerine yazma. Var olan PR’ı ilişkilendir. |
| Merge | [GitHub merge API](https://docs.github.com/en/rest/pulls/pulls#merge-a-pull-request) ile beklenen head SHA, uzak merge durumu | Head değiştiyse dur. Base riski için dal kuralları ve yeniden doğrulama gerekir. |
| Slack bildirimi | Workspace, kanal, thread ve varsa kayıtlı mesaj kimliği | Teslim belirsizse otomatik yeniden gönderme kapalıdır. Operatör kontrol eder. |

Dış servis kesin koşullu yazımı desteklemiyorsa son kontrol ile gönderim arasında yarış kalır. Kabul ölçütü belirsizliği gizlemeden yinelenen otomatik yazımı önlemektir. Problems ekranında “uzakta bulundu”, “yeniden göndermeyi onayla” ve “vazgeç” kararları denetim izi bırakır.

## 6. Agent ve runner modeli

### Agent, adım ve görev · P21

[Aktif hedefin workflow kararları ve kabul koşulları](workflow.tr.md) bu planın parçasıdır. Agent kalıcı AI kimliğidir. Görev adımda yazılır. Komut, onay, kontrol, bekleme, bildirim ve dış eylem ayrı adım türleridir. Workflow sırası ve dalları kullanıcıya aittir. Okuma, taslak düzenleme, komut ve yayın sınırları ayrı uygulanır. Runs süreleri kuyruk, VM açılışı, checkout, restore, build, test ve model sürelerine ayrılır.

### P23 · Abonelikle giriş

İlk kurulumda ve **Connections** ekranında TermLoop’taki gibi iki bağımsız seçenek sunulur. Tek bir uygun hesabı bağlamak yeterlidir. Kullanıcı terminal açmadan ve API anahtarı girmeden giriş yapabilir. MergeYard cihaz eşleştirmesi ayrı kalır.

| Seçenek | Giriş yapıldığında |
|---|---|
| **Claude subscription** | **Sign in** resmî [Claude Code girişini](https://code.claude.com/docs/en/authentication) başlatır. Kullanıcı tarayıcıda kendi Claude hesabıyla onay verir. Girişi ve oturumu Claude Code yönetir. |
| **ChatGPT subscription** | **Sign in** [Codex’in ChatGPT girişini](https://developers.openai.com/codex/app-server/#auth-endpoints) başlatır. Tarayıcıda onay verilir. Cihaz kodu gerekirse kullanıcı kodu resmî sağlayıcı sayfasına girer. |

- **P23A · Bağlantı.** Kurulu program ve bu kuruluma ait oturum denetlenir. Program eksikse kurulum yolu gösterilir. Giriş sırasında bekleme, iptal ve yeniden deneme görünür. Başarı, sağlayıcıda doğrulanan hesap ve erişim türüyle gösterilir. Yeniden açılışta durum okunur. Hesabı yeniden bağlama ve bağlantıyı kesme aynı ekrandadır.
- **P23B · Kullanım.** Agent ve proje Assistant’ı için seçilen sağlayıcı ve model görünür. Hesap bağlantılarını yalnız yönetici yönetir. Mevcut Anthropic API bağlantısı ayrı kalır. Yanlış hesap türü, oturum kaybı veya kota sınırı açıkça bildirilir. İş başka hesaba ya da ücretli API’ye kendiliğinden geçmez. Teknik hata No dalını tetiklemez.
- **P23C · Kapsam.** Kişisel Mac’te kullanıcı kendi hesabını bağlar. Ekip sunucusuna Mac oturumu taşınmaz. Bir kişinin aboneliği ekipte ortak kullanılmaz. [Anthropic’in Claude Code koşulları](https://code.claude.com/docs/en/legal-and-compliance) ve [OpenAI’ın desteklenen kullanım biçimleri](https://developers.openai.com/siwc) dağıtım ve iş türü bazında kontrol edilir. Ticari veya barındırılan hizmetlerde Codex App Server oturumu kullanılmaz. Desteklenmeyen durumda neden gösterilir.

Giriş, sağlayıcının resmî uygulamasında tamamlanır. MergeYard kendi Claude OAuth istemcisini oluşturmaz. Parola, oturum belirteci ve yenileme anahtarı alınmaz veya kopyalanmaz. Tek kullanımlık bağlantı ve kod yalnız giriş işlemini başlatan yöneticiye gösterilir. Bunlar loglara, genel durum yanıtlarına, yedeğe veya VM’e girmez. Bağlantıyı kesmek kullanıcının Terminal veya TermLoop oturumunu kapatmaz. Aşağıdaki araç sınırları ve [Assistant’ın mesaj sınırı](workflow.tr.md) iki bağlantıda da geçerlidir.

### Yetki sınırları

- Provider adaptörü boş çalışma dizini, hesaba özel HOME, temiz ortam ve sınırlı ağ erişimiyle çalışır. Yerleşik shell, dosya, eklenti ve proje kaynaklı araç yapılandırmaları kapalı olmalıdır. Her sağlayıcı ve desteklenen sürüm için bu sınır kanıtlanır. Sağlanamıyorsa o mod kapatılır. API kullanımı ayrıca seçilir.
- İlk sürümde model araç çağırmaz. Motor yalnız adımın gerektirdiği işlemleri yürütür. Her çağrı motor tarafından yeniden yetkilendirilir. Repo talimatları yetki değiştiremez. Host üzerinde proje script’i veya hook çalışmaz. Kaynak aktarımı sabit commit üzerinden yapılır. Gerekli Git işlemleri sistem ve repo yapılandırması sınırlandırılmış gitio adaptöründen geçer.
- Provider, GitHub ve Slack kimlikleri build ortamına verilmez. Özel NuGet kaynağı için host relay yalnız izinli kaynak ve paket okuma yollarına kısa süreli erişim sağlar. Yönlendirme, özel paketlerin başka kaynağa düşmesi, log sızıntısı ve erişim iptali test edilir.
- Dış fork’ta komut ve Write varsayılan olarak engellenir. Kalıcı VM ve Docker daemon erişimi tüm guest’i etkileyebilir. Farklı güven düzeyleri arasında yalnız klasör ayırmak yeterli değildir. Güven değişiminde temiz imajdan yeniden oluşturma veya ayrı güven alanı gerekir. PR cache’i daha yetkili işe aktarılmaz.

### Genişletilebilir runner mimarisi · P20

Kullanıcı kararıyla P01–P19 kapsamına P20 eklendi. Workflow, çalıştırılacak işi ve gereksinimlerini belirler. Proje hangi yürütme ortamının kullanılacağını belirler. Bu sürümde yalnız Lima vardır. Yeni bir yöntem eklenirken aynı workflow tanımı, kuyruk ve onay kuralları korunur.

- Runner yöneticisi sıra, kapasite ayırma, SHA doğrulama, iptal, deneme sonucu ve kalıcı kayıtları yönetir.
- Yürütme katmanı ortamın uygunluğunu denetler, işi başlatır, temizler ve yarım kalan çalışmayı uzlaştırır. Makine sağlayıcısı yaşam döngüsü, kapasite, komut aktarımı ve tünelden sorumludur. Linux içindeki systemd izolasyonu, ölçüm ve temizlik, aynı koşulları sağlayan uzak makinelerde de kullanılabilir. Docker ve Kubernetes için systemd zorunluluğu yoktur. Proje ekranında yalnız Lima VM seçilebilir. Docker, Kubernetes, Remote Runner ve Local Process seçenekleri Coming next başlığında pasiftir. İş tanımına sağlayıcı token’ı girmez. Yürütme katmanı veritabanına veya yayın yetkisine sahip olmaz.
- Remote Runner bir konum seçeneğidir. Yerel ya da uzak bir konum farklı yöntemlere ev sahipliği yapabilir. Testcontainers için Docker erişimi ayrı bir iş gereksinimidir. Docker, Kubernetes ve isteğe bağlı güvenilir yerel süreç yöntemleri ileride değerlendirilecek. Bir gereksinim karşılanamazsa iş açık bir nedenle bekler veya engellenir. Otomatik olarak host üzerinde komut çalıştırılmaz.
- İkinci yöntem eklenmeden önce yöntem ve konum kimliği her etkin iş için kalıcı olmalı. Çalışan işin iptali ve kurtarılması aynı ortama gitmeli. Ortam değişiminde çalışan işler korunmalı.

### VM yaşam döngüsü ve kaynaklar

İki platformda tek [Lima sürücüsü](https://lima-vm.io/docs/config/vmtype/) hedeflenir. Mac’te uyumlu cihazlarda VZ, Linux’ta QEMU/KVM doğrulanır. İlk hedef Apple Silicon ve Linux x86_64’tür. ARM üzerinde yalnız x86 imaj gerektiren testler ayrıca raporlanır. Uygun runner yoksa host shell veya eski iş container’ına sessiz geçiş yapılmaz. Docker Engine yalnız ihtiyaç duyan projelerde guest içinde Testcontainers ve Compose için kurulur.

1. Proje başına yalnız ihtiyaç olduğunda VM açılır. Aynı güven alanındaki bağımsız komut ve Write işleri tek VM’de kapasiteye göre paralel çalışır. API üzerinden Read işleri VM slotu tüketmez ve ayrı bir eşzamanlılık sınırına tabidir. Farklı projeler ancak makine bütçesi yeterliyse aynı anda çalışır.
2. Önerilen ilk bellek bütçesi fiziksel RAM’den en az 4 GiB veya yüzde 25’in büyüğünü ayırır. 16 GiB Mac’te 12 GiB bütçeye iki adet 8 GiB VM sığmaz. İkinci proje bekler. Bu hesap üst sınırdır. Gerçek bellek baskısı, disk ve CPU ayrıca kontrol edilir. Boştaki VM başka işe kaynak gerektiğinde durdurulur.
3. **Create Runner** önce sanallaştırma, disk, ağ ve imaj doğrulamasını yapar. Sonra VM, araçlar, paket erişimi ve repo doğrulaması gelir. **Configured**, **Stopped**, **Starting**, **Ready**, **Busy** ve **Failed** ayrıdır. Durdurulmuş sağlıklı VM otomatik uyandırılır.
4. Kurulum agent’ı sabitlenmiş araç sürümleri ve komutlarıyla plan önerir. Admin onayı plan özetine bağlanır. Root yalnız guest içindeki bu özel kurulum sırasında, diğer işler dışarıda tutulurken verilir. PR veya trial içeriği root planını değiştiremez. Yeni plan tekrar onay ister.
5. Her iş temiz checkout, HOME, geçici dizin ve kendi Compose proje adını alır. Başarı, hata ve iptalde süreçler, servisler, volume ve ağ kalıntıları temizlenir. Temizlik doğrulanamazsa VM karantinaya alınır. Yardımcı doğrulama aynı slotta ardışık yürür. İkinci slot bekleyerek kilitlenmez.
6. Nucleus için .NET SDK seçimi, özel feed’den önbelleksiz gerçek restore, build, seçili unit test ve Testcontainers örneği ayrı kanıt verir. Feed index’inin açılması tek başına yeterli değildir. İkinci koşu sıcak cache’i ve erişim iptalini ayrıca ölçer.
7. Güncellemede yeni iş kabulü durur, çalışan işler bitmeden motor değiştirilmez. Uyku dönüşünde guest zamanı, ağ, süreç ve disk durumu kontrol edilir. Güncelleme kesintisi veya oturum kapanışı durumunda attempt kurtarma yolu çalışır.

### Tek proje VM’sinde paralel runner’lar

Her slot bir yürütme denemesine ayrılan geçici çalışma alanı ve kaynak bütçesidir. Paralellik arttığında yeni VM açılmaz. Aşağıdaki örnekte üç bağımsız işin kaynakları yeterli, güven düzeyleri aynı ve hiçbirinin ortak Docker daemon’ına ihtiyacı yoktur.

```text
Nucleus VM
├── Runner 1 → Worktree A → PR 808 → Unit Tests
├── Runner 2 → Worktree B → PR 905 → Fixer
├── Runner 3 → Worktree C → PR 906 → Integration Test Writer
├── Ortak, salt okunur SDK’lar
└── Güven alanına özel, doğrulanmış paket önbelleği
```

**Otomatik kapasite.** Project settings → Runner altında varsayılan **Auto** olur. Yönetici eşzamanlı iş sayısına üst sınır koyabilir. Zamanlayıcı önce host bütçesinden VM’yi bir kez ayırır. Ardından VM içinde işletim sistemi payını düşer ve her işin CPU, RAM, disk ve özel kaynak ihtiyacını kalan bütçeyle karşılaştırır. Gereksinimi bilinmeyen ağır iş ilk ölçümde tek başına çalışır. Sonraki tahminler aynı proje ve adımın ölçülen tepe tüketimine güvenlik payı ekler.

Örnek olarak 4 vCPU ve 8 GiB VM’de sisteme 1 vCPU ve 2 GiB ayrılırsa işler için 3 vCPU ve 6 GiB kalır. Her biri 1 vCPU ve 2 GiB isteyen üç iş sığar. İlk iş 4 GiB istiyorsa yanına yalnızca bir 2 GiB iş alınır. Bunlar planlama örnekleridir. Nucleus için gerçek sınırı ölçümler belirler.

| Durum | Zamanlayıcı kararı |
|---|---|
| Bağımsız PR’lar, yeterli bütçe | Tek işlemde slot, kaynak ve gerekli kilitleri ayır. İşleri paralel başlat. |
| Aynı hedef branch’e iki yazar | Tek yazara izin ver. Bekleyenin kaynak SHA’sını tekrar kontrol et. |
| Bir adım öncekinin sonucuna bağlı | Workflow kararı oluşana kadar bekle. Henüz slot ayırma. |
| Ortak Docker soketi, root kurulumu veya VM bakımı | VM’yi özel kullanıma ayır. Aktif işler bitmeden başlatma. Normal slotlara soket veya root verme. |
| Çakışan sabit port veya yalıtılamayan servis | Çakışan işleri sırala. Kaynak ihtiyacı baştan belirlenemiyorsa özel çalışma iste. |
| Kaynak yetersizliği | Yeni iş alımını azalt. Çalışan işleri kesme. Boş VM’ye bile sığmayan işi gerekçesiyle Blocked göster. |

Her denemeye ayrı Unix kullanıcısı, bağımsız Git metadata’sı olan geçici çalışma ağacı, HOME, geçici dizin, yazılabilir paket katmanı, ağ alanı ve cgroup v2 sınırları verilir. İşler ortak Git dizinine veya SDK’lara yazamaz. Yalıtım doğrulanamazsa paralellik açılmaz. Paylaşılan VM yalnız aynı güven alanına hizmet eder.

Kuyrukta uzun bekleyen ağır iş için yeni küçük işlerin kabulü gerektiğinde durdurulur. Sonradan özel erişim isteyen adım diğer işleri tutarak kilit beklemez. Güvenli bir ara çıktı kaydeder, slotu bırakır ve özel doğrulama işini sıraya alır. İptal ve temizlik yalnız ilgili denemenin kaynaklarını hedefler. Karantinada yeni iş alınmaz, diğer aktif işler tamamlanmadan VM yeniden kurulmaz.

**Ekranlar.** Runner paneli çalışan işleri, ayrılan CPU ve RAM’i, bekleyenleri ve yönetici sınırını gösterir. Runs satırı hangi kaynağın beklendiğini ve varsa engelleyen işi açar. Örneğin “2 iş çalışıyor · 1 iş Docker erişimi bekliyor”. Kapasite beklemek teknik hata sayılmaz.

**Mac dağıtım kapısı** — Temiz Mac’te Homebrew, Docker Desktop ve terminal adımı olmadan kurulumu hedefliyoruz. İlk prototipte Lima dağıtım hakkı, iç ikililerin imzaları, [Apple sanallaştırma gereksinimleri](https://developer.apple.com/documentation/virtualization), notarization ve gerçek VM açılışı doğrulanır. Bu kanıt olmadan tek tık kurulum sözü verilmez.

## 7. Problems ve ekran davranışı

Sol menüde **Problems** proje bazlı açık sorun sayısını gösterir. Sunucu genelindeki görünüm yalnız yetkili projeleri toplar. Aynı sorun yüz kez tekrarlanınca yüz kart oluşmaz. Gruplama anahtarı proje, etkilenen bağlantı veya runner, hata kodu ve çözüm kapsamıdır. Her run ayrı kanıt olarak kalır.

| Örnek | Kullanıcıya gösterilecek bilgi | Eylem |
|---|---|---|
| New Relic erişimi eksik | Hangi hesap ve adımın engellendiği, son doğrulama, etkilenen değişiklikler | Bağlantıyı aç → erişimi doğrula → denemeyi tekrarla |
| NuGet restore başarısız | Kaynak adı, kimlik veya ağ ayrımı, maskelenmiş hata ve aşama | Paket erişimini kontrol et → gerçek restore çalıştır |
| Runner durdurulmuş | Başlatma ilerlemesi ve bekleme süresi | Otomatik başlat. Yalnız başarısız olursa sorun aç. |
| Slack teslimi belirsiz | Hedef thread, zaman, çalıştırma ve tekrar riski | Uzak mesajı kontrol et → operatör kararı |

Agent raporu hata kodu, kısa açıklama, kanıt referansı, etkilenen kaynak ve önerilen adım taşır. Motor doğrular ve hassas veriyi maskeler. Agent hiç başlayamazsa aynı raporu motor üretir. Tekrar deneme yetkiyi yeniden kontrol eder. Ayarı kaydetmek sorunu kapatmaz. Başarılı doğrulama veya gerekçeli operatör kararı gerekir.

## 8. Temiz başlangıç

26 Aralık kullanıcı kararıyla veri aktarımı kapsamdan çıkarıldı. Her yeni Mac ve Linux kurulumu boş ve bağımsız başlar. Yönetici bağlantıları, projeleri, izinleri ve workflow adımlarını yeniden tanımlar. Eski uygulamanın veri dizini okunmaz, çalışma durumu değiştirilmez. Mevcut MergeYard kurulumları yeniden açıldığında kendi verilerini korur.

İlk başarılı GitHub taraması açık PR başlıklarını kaydeder. Bu işlem mevcut commit’leri çalıştırmaz veya yorum göndermez. İzleme açıldıktan sonra gelen yeni commit yalnız bir kez işlenir. Aynı depoda birden fazla kurulumun yayın yapması bağımsız dış etkiler üretir. Yayın yetkisini yalnız seçilen kurulumda açın.

## 9. Teslim sırası ve çıkış koşulları

| Dilim | Çalışan çıktı | Sonraki dilime geçiş şartı |
|---|---|---|
| 0 — Referans | Sahte GitHub, Slack, provider ve kontrollü saatle kara kutu testleri | Aynı senaryo eski uygulamada tekrar üretilebilir. Bilinen hatalar hedef davranıştan ayrılır. |
| 1 — Teknik kanıt | İmzalı Mac deneme paketi, Linux KVM denemesi, P23 abonelik girişi ve CLI araç sınırı | Temiz makinelerde VM açılır, servis pencere kapanınca sürer, provider host dosyasına erişemez. |
| 2 — İlk dikey akış | Tek motor, SQLite, oturum, React, bir PR → Read trial → Runs → Problems | Mac ve Linux’ta aynı senaryo çalışır. Hazırlıkta ilk kayıt kaybolmaz. |
| 3 — Gerçek yayın | Polling, karar, etki defteri ve PR incelemesi | Çökme ve SHA yarış testleri geçer. Belirsiz yazım görünür. |
| 4A — Komutlar | Lima, kurulum, NuGet, unit tests, Write, fix, tekrar kontrol | Nucleus eşdeğerinde soğuk ve sıcak restore, build, test ve temizleme geçer. |
| 4B — Paralel runner’lar | Tek VM, ayrı worktree’ler, otomatik kapasite ve özel kaynak kilitleri | Mac ve Linux’ta P16–P19 geçer. Nucleus yükünde seri ve paralel süreler, tepe RAM ve hata oranı karşılaştırılır. |
| 5 — Ekip davranışı | Slack istek, onay, merge sonrası kontroller, agent ve proje yönetimi | Aşağıdaki davranış matrisi iki dağıtımda geçer. |
| 6 — Temiz başlangıç | Bağımsız kurulum ve ilk tarama | Eski veriler okunmaz. İlk taramada yayın yapılmaz. |
| 7 — Dağıtım | İmzalı DMG, Linux kurucu, yükseltme ve geri yükleme | Temiz kurulum, aktif iş sırasında güncelleme ve kesinti kurtarması geçer. |

İlk ürün teslimi 4B’yi içerir. Tek slot, 4A’daki doğrulama aşaması ve kapasitesi sınırlı makineler için güvenli çalışma biçimidir. Ayrı mTLS worker, uygulama içi uzak WebView ve çevrimdışı demo sonraya kalır.

## 10. Uçtan uca kabul matrisi

İki uygulamada aynı girdiye karşı görünen durum, kayıtlar ve dış etkilerin sayısı karşılaştırılır. Her satır için senaryo kimliği, veri seti, eski çıktı, beklenen fark, Mac ve Linux sonucu saklanır. Aşağıdaki liste henüz çalıştırılmamış kabul planıdır.

| Kimlik | Senaryo | Geçme ölçütü |
|---|---|---|
| P01 | Proje ekle, geliştiriciyi kapat, workflow’u düzenle | Kapsam dışı PR çalışmaz. Açık run’ın sürümü değişmez. |
| P02 | PR aç → review → unit tests → fix → tekrar kontrol | Doğru dal, korunan yollar, deneme limiti ve tek yayın doğrulanır. |
| P03 | Review → onay → geliştirici bildirimi | Onay yetkisi ve doğru Slack alıcısı korunur. Yayın kapalıysa dış etki yoktur. |
| P04 | Slack talebi → soru → yanıt → insan onayı | Thread, yetki ve onay kapsamı korunur. Aynı olay ikinci talep açmaz. |
| P05 | Merge → deploy → New Relic → bekle → tekrar dene | Eksik bağlantı Problem açar. Not yet zamanlayıcısı yeniden başlatmada kaybolmaz. |
| P06 | Trial, manuel iş, step helper, iptal | Runs anında görünür. Trial workflow’u ilerletmez. İptal edilen iş kaynak bırakmaz. |
| P07 | Nucleus örneği, özel NuGet, Testcontainers | Soğuk ve sıcak çalışma, izin iptali, hata ayrımı ve temizleme kanıtlanır. |
| P08 | Agent, araçlar, hesaplar, üyeler, sunucu sağlığı, eski bağlantılar | Yetki matrisi ve ekran bağlantıları korunur. Eski kayıt bağlantıları yeni bir kaydı açmaz. Yetki iptali açık akışı keser. |
| P09 | Gönderim sonrası DB kaydından önce çökme, arada push | Otomatik çift yayın yoktur. Eski SHA için bekleyen etki durur. |
| P10 | Sekiz sekme, bağlantı kaybı, eski cursor | Arayüz aynı son duruma ulaşır. Görünür tekrar veya kayıp yoktur. |
| P11 | Hatalı Host, Origin, eksik oturum, biletsiz WS | Yetkisiz istemci veri alamaz veya komut başlatamaz. |
| P12 | Güvenilmeyen repo talimatı, fork ve kirli cache | Host ve sır erişimi engellenir. Yetkili iş kirli cache kullanmaz. |
| P13 | İki proje, düşük RAM, uyku, kapanış ve güncelleme | Kapasite aşılmaz. İş devam eder veya deneme güvenle uzlaştırılır. |
| P14 | Boş kurulum ve ilk GitHub taraması | Proje, geçmiş ve onay yoktur. Mevcut PR’lar için otomatik run veya yayın oluşmaz. |
| P15 | Bağımsız Linux kurulumu | Linux Mac bağlantısı olmadan çalışır. İlk yeni olay yalnız bir kez işlenir. |
| P16 | Üç bağımsız PR, yeterli kaynak ve tek VM | Üç iş zaman olarak örtüşür. Birinin iptali diğer ikisinin dosyalarını, Git durumunu veya süreçlerini etkilemez. |
| P17 | 8 GiB VM, farklı iş boyutları ve yönetici sınırı | Bütçe ve üst sınır aşılmaz. Büyük iş aç kalmaz. Kuyruk nedeni görünür. |
| P18 | Docker, sabit port, root kurulumu ve aynı branch’e iki yazar | Çakışan işler aynı anda çalışmaz. Bekleyen yazar güncel SHA’yı doğrular. Kilit döngüsü oluşmaz. |
| P19 | Paralel restore, kirli cache ve motorun çökmesi | İşler birbirinin yazılabilir katmanını göremez. Kurtarma sonrası sahipsiz slot veya çift yayın kalmaz. |
| P20 | Yürütme yönteminden bağımsız runner yönetimi | Aynı yönetici gerçek Lima ve test uygulamasıyla çalışır. İptal ve hata temizliği, kapasite, karantina ve yeniden başlatma korunur. Workflow’da yöntem seçimi yoktur. |
| P21 | [Agent, görev, deterministik adımlar ve akış görünümü](workflow.tr.md) | Tek Agent ile dört farklı görev, sabit sürüm, daraltılan izinler, güvenli bağlam ve agentsız akış Mac ve webde doğrulanır. |
| P22 | [Proje Assistant’ı ve ortak kütüphaneler](workflow.tr.md) | Workflow yalnız Assistant ile konuşarak oluşturulur ve düzenlenir. Seçili proje ve ortak Agents ile Saved steps yönetilir. Başka projeler ve sunucu yönetimi erişim dışıdır. Sürüm, onay ve kapsam testleri geçer. |
| P23 | TermLoop tarzı Claude Code ve Codex abonelik girişi | Her sağlayıcıyla temiz kurulumdan giriş, yeniden açılış, Assistant mesajı ve yayınsız PR denemesi ayrı ayrı geçer. İptal, süre aşımı, kota, yanlış hesap ve yetki iptalinde izinsiz erişim, çift çağrı veya otomatik API geçişi olmaz. |
| P24 | [Doğal sohbetle esnek workflow ve uygulama yönetimi](workflow.tr.md) | Kullanıcı birden fazla adımı tek mesajda tarif eder, taslakta dalları görür ve sonraki mesajlarla düzeltir. Değişiklikten önce etki görünür. İşlem yetkisi güncel oturumla sınırlıdır. |

## 11. Claude Fable incelemesi ve karar kaydı

Fable referans sürümü salt okunur inceledi. Test çalıştırmadı. İlk taslağa verdiği karar **koşullu devam** oldu. Aşağıdaki revizyonlar benim önerimdir. Fable revize edilmiş belgeyi yeniden incelemedi. İlk teslimde tek slot önerisinden ayrıldık. Paralellik kullanıcı kararıyla ilk teslim kapsamına alındı ve P16–P19 doğrulamasına bağlandı.

| İnceleme koşulu | Plandaki karar | Kanıt |
|---|---|---|
| Aynı anda beş büyük dönüşümü teslim etme | Dilim 0–7, önce eski davranışın testi | P01–P19 |
| Motoru Mac penceresinden ayır | LaunchAgent ve systemd ile aynı motor | P13 |
| Dış yazımları tek tek uzlaştır | Etki tablosu ve belirsiz teslimde insan kararı | P03, P09 |
| Provider ve VM’siz okuma sınırını kanıtla | GitHub API ve izinli araçlar, desteklenmeyen mod kapalı | P11, P12, P23 |
| Üretim runner’ının yerini seç | Lima ile KVM destekli Linux, isteğe bağlı ters proxy | P07, P15 |
| İlk taramada geçmiş işleri tetikleme | Mevcut commit’leri başlangıç durumu olarak kaydet | P14 |

**Başlangıç kararı** — Önce referans testleri ve iki platformda küçük teknik kanıt. Bunlar geçerse ilk ürün akışı gerçek PR üzerinde salt okunur denemedir. Eski uygulamanın çalışması bu kurulumdan bağımsızdır.
