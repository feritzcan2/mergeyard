# MergeYard • Mimari karar ve geçiş planı

**Durum** — Tasarım önerisi, 26 Aralık 2026. Referans sürüm `9a9cacd`. Claude Fable’ın bağımsız incelemesi koşullu devam yönünde. Bu belge önerilen davranışı tarif eder. Uygulama, performans ve geçiş henüz doğrulanmadı.

## 1. Ürün kararı

Kullanıcı Mac’te tek uygulama indirir, kendi reposuyla bir PR incelemesi dener ve aynı projeyi daha sonra Linux’a taşıyabilir. Sunucuda ekip tarayıcıdan çalışır. İki ortamda da aynı React ekranları aynı MergeYard motoruna bağlanır. Projeyi Linux’a taşıdıktan sonra Mac’in açık kalması gerekmez.

**İlk sürüm için önerim** yeni bir MergeYard deposu, tek Rust motoru, tek React uygulaması ve iki dağıtım paketi. Mac uygulaması motorun yaşam döngüsünden bağımsızdır. İlk üretim hedefi KVM erişimi olan bir Linux makinesidir. KVM’siz VPS mevcutsa bu makineye HTTPS erişimi sağlayabilir. Mac ve Linux arasında canlı çift yönlü senkronizasyon kapsam dışıdır.

| Kullanım | Kullanıcı ne açar? | İşler nerede çalışır? | Kapanınca ne olur? |
|---|---|---|---|
| Mac’te yerel deneme | İmzalı DMG’den MergeYard.app | Oturumdaki MergeYard servisi ve gerektiğinde Lima VM | Pencere veya arayüz kapansa da servis devam eder. Uyku sırasında ilerleme garantisi yoktur. |
| Linux’ta ekip | HTTPS dashboard | systemd servisi ve aynı makinede Lima VM | Tarayıcı kapansa da çalışma sürer. |
| Mac’ten ekip sunucusu | Kayıtlı sunucu bağlantısı sistem tarayıcısında açılır | Linux | Yerel proje veya ikinci worker oluşturulmaz. |
| Sanallaştırmasız makine | Dashboard ve API üzerinden inceleme | Yalnız uygun salt okunur işler | Komut gerektiren adım engellenir. Ekran eksik koşulu ve çözümü açıklar. |

### Kullanıcının ilk beş dakikası

1. **Bu Mac’te dene** veya **Takım sunucusunu aç** seçilir. Sunucu bağlantısı seçildiyse yerel motor ve VM başlatılmaz.
2. Yerel denemede motor durumu, GitHub bağlantısı ve desteklenen agent hesabı kontrol edilir. Oturum açma gerekir. İlk PR, sabit bir commit üzerinden salt okunur incelenebilir.
3. **Run trial** seçilince Runs satırı hemen oluşur. Komut gerekiyorsa CPU, RAM, disk, ilk indirme ve erişim gereksinimleri gösterilir. Kullanıcı **Create Runner** ile kurulumu başlatır.
4. İlk kurulum sırasında sunucu, paket kaynağı ve gerçek proje doğrulaması ayrı satırlarda izlenir. Başarısız adım doğrudan ilgili ayara bağlanır. İlk indirme ve büyük projelerin derlenmesi için beş dakika garantisi verilmez.

### Ürün adı ve teknik kimlikler

Ürünün tek adı **MergeYard**. Arayüz, kurulum, bildirimler, loglar, yardım belgeleri ve entegrasyonların yeni ürettiği metinler bu adı kullanır. Önerilen depo adı `mergeyard`, Mac uygulaması `MergeYard.app`, Linux servisi `mergeyard.service`, paket kapsamı `@mergeyard/`, ortam değişkeni öneki `MERGEYARD_` ve istemci tipi `MergeYardClient` olur.

Yeni kurulum kendi veri dizinini kullanır. Eski dizin adları, yapılandırma anahtarları ve yayın işaretleri yalnızca geçiş ve geriye uyumluluk için tanınır. İçe aktarılan geçmiş kayıtlar ve kullanıcı içerikleri korunur. Sürüm öncesinde arayüz, paket ve dağıtım çıktıları eski marka kalıntıları için taranır.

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
migration/             eski biçimi okuyan tek yönlü dönüştürücü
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

| Profil | Kod erişimi | Komut ve yayın sınırı |
|---|---|---|
| Read | GitHub API üzerinden sabit SHA’daki diff ve gerekli dosyalar | VM gerekmez. Agent shell açamaz. Workflow izin verirse motor inceleme yayınlayabilir. |
| Read + Run Commands | Geçici VM çalışma dizini | Derleme ve test dosya üretebilir. Kaynak değişikliği dışarı çıkarılmaz. |
| Write | Sabit kaynak üzerinde düzenleme araçları, ilk sürümde VM gerekir | Patch üretebilir. Shell kapalıdır. Motor korunan yolları ve politikayı kontrol eder. |
| Write + Run Commands | VM’de aynı işe ait düzenleme ve komut araçları | Test sonucu ve patch doğrulanır. Yalnız izinli gerçek işte motor branch veya PR yayınlar. |

**PR review varsayılanı** API üzerinden Read. Komutlar açıkça istendiğinde runner alınır. Mevcut projelerin izinleri içe aktarılırken sessizce değiştirilmez. Runs süresi kuyruk, VM açılışı, checkout, restore, build, test ve model sürelerine ayrılır. Yirmi dakikalık incelemede gecikmenin nerede olduğu görülebilir.

### Yetki sınırları

- Provider adaptörü boş çalışma dizini, hesaba özel HOME, temiz ortam ve sınırlı ağ erişimiyle çalışır. Yerleşik shell, dosya, eklenti ve proje kaynaklı araç yapılandırmaları kapalı olmalıdır. Her sağlayıcı ve desteklenen sürüm için bu sınır kanıtlanır. Sağlanamıyorsa o mod kapatılır veya doğrudan API adaptörü seçilir.
- Model yalnız run’a bağlı dar araçları çağırır. Her çağrı motor tarafından yeniden yetkilendirilir. Repo talimatları yetki değiştiremez. Host üzerinde proje script’i veya hook çalışmaz. Kaynak aktarımı sabit commit üzerinden yapılır. Gerekli Git işlemleri sistem ve repo yapılandırması sınırlandırılmış gitio adaptöründen geçer.
- Provider, GitHub ve Slack kimlikleri build ortamına verilmez. Özel NuGet kaynağı için host relay yalnız izinli kaynak ve paket okuma yollarına kısa süreli erişim sağlar. Yönlendirme, özel paketlerin başka kaynağa düşmesi, log sızıntısı ve erişim iptali test edilir.
- Dış fork’ta komut ve Write varsayılan olarak engellenir. Kalıcı VM ve Docker daemon erişimi tüm guest’i etkileyebilir. Farklı güven düzeyleri arasında yalnız klasör ayırmak yeterli değildir. Güven değişiminde temiz imajdan yeniden oluşturma veya ayrı güven alanı gerekir. PR cache’i daha yetkili işe aktarılmaz.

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

## 8. Veri geçişi ve geri dönüş

Referans depoda [store şeması](https://github.com/feritzcan2/termloop-teams/blob/9a9cacd/modules/store/src/lib.rs) 68, [kontrol protokolü](https://github.com/feritzcan2/termloop-teams/blob/9a9cacd/deploy/teams/README.md) v10’dur. Bunlar ayrı sürümlenir. Görünür davranışlar için [mevcut sayfa ve bağlantı listesi](https://github.com/feritzcan2/termloop-teams/blob/9a9cacd/clients/web/src/renderer/state/route.ts) başlangıç envanteridir.

### Eski uygulama → MergeYard

1. **Keşif ve prova.** Kaynağın sürümünü doğrula. Snapshot, journal, run_history, provider_cache, hesap dizinleri ve harici logların envanterini çıkar. Eski şemayı gerekirse izole bir kopyada desteklenen eski sürümle yükselt. Kaynağın tutarlı ve geri açılabilir yedeğini doğrula.
2. **Dönüşüm.** Proje, üye, agent, geliştirici izinleri, tetikleyici kapsamı, varsayılan agent, workflow, request, thread, geçmiş ve onayları sabit eski kimliklerle eşle. Steward kaydından gerekli otomasyon davranışını çıkar. Playbook ile workflow farklarını raporla. Eşlenemeyen eski run’lar salt okunur arşivde kalır. Onay kapsamı kanıtlanamazsa yeniden onay iste.
3. **Prova raporu.** Nesne sayıları, eski ve yeni kimlikler, kapsam farkları, eksik dosyalar ve yeniden bağlanacak hesaplar listelenir. İçe aktarma iki kez çalıştığında aynı sonucu üretmelidir. Bilinmeyen tetikleyici veya yetki sessizce genişletilmez.
4. **Gölge karşılaştırma.** Aynı kaydedilmiş olay akışı iki motora beslenir. Uygunluk, adım yönü, zamanlayıcı, yetki ve beklenen dış yazım karşılaştırılır. Model cevabı sabitlenir. Yeni sistemin gerçek yayın yetkisi kapalı tutulur.
5. **Kesim.** Eski sistem yeni iş almayı durdurur. Aktif işler tamamlanır. Kaynağa yeniden başlatmada da geçerli bir yayın kilidi eklenir. Arka plan tetikleyicileri ve dış yazımlar durur. Eski sürüm kilidi uygulayamıyorsa servis ve otomatik başlatma kapatılıp yazma erişimi kaldırılmadan hedef açılmaz.
6. **Son aktarım.** Son durum, kaynak cursor’ları, geçmiş bot işaretleri ve tamamlanmış etkiler taşınır. Açık PR’lar mevcut durum olarak tanınır. Kesim sırasında gelen olaylar uzlaştırılır. İlk taramada geçmiş değişiklikler için sıfır yeni yayın şarttır. Yeni gelen işler operatör onayına kadar bekler.
7. **Etkinleştirme.** Önce bir pilot projede salt okunur doğrulama, sonra kontrollü gerçek yayın yapılır. Kaynak kilitli kalır. Yeni sisteme özgü kullanıcı değişiklikleri veya ilk dış yazım öncesinde hedef kapatılarak kaynağa dönülebilir. Bu sınırdan sonra otomatik rollback yoktur. Etki kayıtları uzlaştırılır ve ileri düzeltme yapılır.

### Yeni Mac → yeni Linux

Aynı sürümlü mantıksal paket, bütünlük özeti ve şifreli aktarım kullanılır. Tam disk, VM, worktree, mutlak yol veya oturum çerezi kopyalanmaz. GitHub, Slack, provider, registry, New Relic ve webhook bağlantıları yeniden doğrulanır. Linux runner sıfırdan hazırlanır. Kaynak Mac’te yerel proje arşivlenir, bağlantı Linux’a yöneltilir. Kesim ve tek yayıncı kuralları burada da geçerlidir.

## 9. Teslim sırası ve çıkış koşulları

| Dilim | Çalışan çıktı | Sonraki dilime geçiş şartı |
|---|---|---|
| 0 — Referans | Sahte GitHub, Slack, provider ve kontrollü saatle kara kutu testleri | Aynı senaryo eski uygulamada tekrar üretilebilir. Bilinen hatalar hedef davranıştan ayrılır. |
| 1 — Teknik kanıt | İmzalı Mac deneme paketi, Linux KVM denemesi, CLI araç sınırı | Temiz makinelerde VM açılır, servis pencere kapanınca sürer, provider host dosyasına erişemez. |
| 2 — İlk dikey akış | Tek motor, SQLite, oturum, React, bir PR → Read trial → Runs → Problems | Mac ve Linux’ta aynı senaryo çalışır. Hazırlıkta ilk kayıt kaybolmaz. |
| 3 — Gerçek yayın | Polling, karar, etki defteri ve PR incelemesi | Çökme ve SHA yarış testleri geçer. Belirsiz yazım görünür. |
| 4A — Komutlar | Lima, kurulum, NuGet, unit tests, Write, fix, tekrar kontrol | Nucleus eşdeğerinde soğuk ve sıcak restore, build, test ve temizleme geçer. |
| 4B — Paralel runner’lar | Tek VM, ayrı worktree’ler, otomatik kapasite ve özel kaynak kilitleri | Mac ve Linux’ta P16–P19 geçer. Nucleus yükünde seri ve paralel süreler, tepe RAM ve hata oranı karşılaştırılır. |
| 5 — Ekip davranışı | Slack istek, onay, merge sonrası kontroller, agent ve proje yönetimi | Aşağıdaki davranış matrisi iki dağıtımda geçer. |
| 6 — Taşıma | İçe aktarma, gölge çalışma, yayın kilidi ve pilot | Çift import ve ilk tarama güvenli. Geri dönüş provası kayıtlı. |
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
| P08 | Agent, araçlar, hesaplar, üyeler, sunucu sağlığı, eski bağlantılar | Yetki matrisi ve eski derin bağlantılar korunur. Yetki iptali açık akışı keser. |
| P09 | Gönderim sonrası DB kaydından önce çökme, arada push | Otomatik çift yayın yoktur. Eski SHA için bekleyen etki durur. |
| P10 | Sekiz sekme, bağlantı kaybı, eski cursor | Arayüz aynı son duruma ulaşır. Görünür tekrar veya kayıp yoktur. |
| P11 | Hatalı Host, Origin, eksik oturum, biletsiz WS | Yetkisiz istemci veri alamaz veya komut başlatamaz. |
| P12 | Güvenilmeyen repo talimatı, fork ve kirli cache | Host ve sır erişimi engellenir. Yetkili iş kirli cache kullanmaz. |
| P13 | İki proje, düşük RAM, uyku, kapanış ve güncelleme | Kapasite aşılmaz. İş devam eder veya deneme güvenle uzlaştırılır. |
| P14 | İki kez import, bekleyen onay ve açık PR | Kayıt sayısı sabittir. Kaynak yazamaz. İlk tarama eski işleri tekrar yayınlamaz. |
| P15 | Mac’ten Linux’a geçiş, Mac tamamen kapalı | Linux aynı projeyi bağımsız yürütür. İlk yeni olay yalnız bir kez işlenir. |
| P16 | Üç bağımsız PR, yeterli kaynak ve tek VM | Üç iş zaman olarak örtüşür. Birinin iptali diğer ikisinin dosyalarını, Git durumunu veya süreçlerini etkilemez. |
| P17 | 8 GiB VM, farklı iş boyutları ve yönetici sınırı | Bütçe ve üst sınır aşılmaz. Büyük iş aç kalmaz. Kuyruk nedeni görünür. |
| P18 | Docker, sabit port, root kurulumu ve aynı branch’e iki yazar | Çakışan işler aynı anda çalışmaz. Bekleyen yazar güncel SHA’yı doğrular. Kilit döngüsü oluşmaz. |
| P19 | Paralel restore, kirli cache ve motorun çökmesi | İşler birbirinin yazılabilir katmanını göremez. Kurtarma sonrası sahipsiz slot veya çift yayın kalmaz. |

## 11. Claude Fable incelemesi ve karar kaydı

Fable referans sürümü salt okunur inceledi. Test çalıştırmadı. İlk taslağa verdiği karar **koşullu devam** oldu. Aşağıdaki revizyonlar benim önerimdir. Fable revize edilmiş belgeyi yeniden incelemedi. İlk teslimde tek slot önerisinden ayrıldık. Paralellik kullanıcı kararıyla ilk teslim kapsamına alındı ve P16–P19 doğrulamasına bağlandı.

| İnceleme koşulu | Plandaki karar | Kanıt |
|---|---|---|
| Aynı anda beş büyük dönüşümü teslim etme | Dilim 0–7, önce eski davranışın testi | P01–P19 |
| Motoru Mac penceresinden ayır | LaunchAgent ve systemd ile aynı motor | P13 |
| Dış yazımları tek tek uzlaştır | Etki tablosu ve belirsiz teslimde insan kararı | P03, P09 |
| Provider ve VM’siz okuma sınırını kanıtla | GitHub API ve izinli araçlar, desteklenmeyen mod kapalı | P11, P12 |
| Üretim runner’ının yerini seç | Lima ile KVM destekli Linux, isteğe bağlı ters proxy | P07, P15 |
| İlk senkronizasyondaki çift yazımı önle | Kaynağa yayın kilidi, etki geçmişi ve gölge prova | P14 |

**Başlangıç kararı** — Önce referans testleri ve iki platformda küçük teknik kanıt. Bunlar geçerse ilk ürün akışı gerçek PR üzerinde salt okunur denemedir. Eski sistem ancak bütün kritik davranışlar, hedef kurulum kapasitesi ve geçiş provası kabul edildiğinde devreden çıkarılır.
