# P21 · Workflow tasarımı

26 Aralık 2026 · Aktif hedefin parçası. Mimari Fable görüşmesi 6edd9c60-43ef-408f-b410-a45454e91c65. Bu sayfa kabul koşullarını tanımlar. Uygulama kanıtı progress.md içinde izlenir.

## Kavramlar

| Terim | Kullanıcının kararı | Saklanan bilgi |
|---|---|---|
| Agent | Kim yapacak? | Kimlik, ad, sürüm, sağlayıcı, model, kalıcı uzmanlık talimatı, azami izinler ve yol kapsamı |
| Prompt | Bu sefer ne yapacak? | AI adımının görev metni. Başarı ölçütü ayrı gösterilir. |
| Task | Bu görevi tekrar kullanacak mıyım? | Adım içinde yazılır. Assistant üzerinden ortak tanıma bağlanabilir. Bağımsız Task kimliği ve zorunlu kayıt akışı yok. |
| Tools | Hangi kaynağa, hangi işlem için erişebilir? | Motorun sunduğu sınırlı yetenekler. Bağlantı anahtarları sunucuda kalır. |
| Runner | Komut nerede çalışır? | Proje ayarı. İlk yöntem Lima VM. İşin gereksinimi desteklenmezse açıklama gösterilir. |
| Trigger | Ne zaman ve hangi kapsamda başlar? | Olay türü, proje filtresi, giriş adımı. PR değişikliği, merge, Slack talebi veya elle başlatma için uygun girdiler. |
| Step | Hangi işlem, hangi girdiler ve hangi sonuç? | Kimlik, tür, ayarlar, girdi referansları, ölçüt, sonuç bağlantıları ve sınırlı yeniden deneme |
| Workflow | Adımlar nasıl bağlanıyor? | Değişmez sürüm, tetikleyiciler, adımlar ve bağlantılar |
| Run | Ne oldu? | Bir tetiklenmenin çalışma kaydı. İlgili adımlar aynı zincirde gösterilir. Aynı adımın her denemesi ayrı izlenir. |

## Assistant ile workflow oluşturma

- Workspace altında Runs, Problems, Requests, Workflow ve Projects var. Yönetim altında Agents, Members, Connections ve Health yer alır. Proje seçimi korunur. Runner ve proje izinleri Projects içindedir.
- 26 Aralık kullanıcı kararıyla workflow oluşturma ve değiştirme yalnız proje Assistant'ıyla konuşarak yapılır. Boş ekranda kullanıcı istediği tetikleyiciyi ve davranışı anlatır. Önceden belirlenmiş adım sırası, elle adım ekleme, bağlantı düzenleme veya workflow kaydetme formu yoktur.
- Akış, Teams görünümündeki gibi soldan sağa okunan salt okunur bir haritadır. Tanımlı her tetikleyicinin ayrı satırı vardır. Kartı seçince adımın görevi, izinleri, girdileri ve sonucu açılır. Discuss this step konuşmayı o adıma bağlar. Dar ekranda tetikleyici üstte durur, her satır yatay kaydırılabilir.
- Harita güncel workflow sürümünü gösterir. Sayaçlar panoya gelen son otomatik çalışmalardan hesaplanır. Her tetikleyicide PR başına en yeni zincir, aynı adımda son deneme kullanılır. Bireysel denemeler sayılmaz. Önceki sürümlerin devam eden veya karar bekleyen işleri haritanın üstünden açılır.
- Ortak hedef aynı satırda bir kez çizilir. Diğer yollar o karta gider. No kartında tekrar sınırı ve sınır dolunca izlenecek yol yazılır. Adım ve bağlantılar yalnız kayıtlı akıştan gelir.
- Asistan yeni akış, yeni adım, bir adımı düzenleme veya kaldırma, tetikleyici, bağlantı, önceki sonuçları kullanma, Agent ve kayıtlı adım bağlama gibi istekleri önizlemeye çevirir. Tam değiştirmede kaldırılanlar ve atlanabilecek onaylar belirtilir. Yönetici öneriyi konuşarak düzeltir, sonra uygulamayı onaylar. Hiçbir sohbet mesajı insan onayını ya da ilk deneme kabulünü veremez.
- Kimlik ve sürüm çözümlemesi sunucuda yapılır. Modelin kapsamına girmeyen proje veya kütüphane verisini kullanıcıdan JSON olarak yazması istenmez. Taslağın değişiklik özeti, etkilediği projeler, çalıştıracağı komutlar ve deneme gereksinimleri yöneticiye gösterilir.
- Karar veren adımlarda Yes ve No, tek sonuçlu adımda Next, terminal adımda bitiş gösterilir. Bağlantı boşsa o dal biter. Teknik hata Problems'a gider ve No dalını tetiklemez. Bekleme süre dolana kadar kalıcıdır. Her kararın No yolu kendi adımını veya geri dönen bir yolu 1–3 kez tekrarlayabilir. Teknik tekrar bütçesi ayrıdır.
- Kaydetme ve etkinleştirme ayrıdır. Yeni veya anlamı değişmiş adım ilk gerçek denemeden geçer. Model, uzmanlık, görev, izin, girdi, komut ve hedef değişikliği denemeyi yeniler. Yalnız görsel konum veya görünen ad bunu gerektirmez. Trial dış yazım yapmaz ve grafı ilerletmez. Dış işlem adımlarında alıcı ve içerik önizlenir.

### İlk çalışma kuralları

- Manuel deneme hiçbir zaman yayınlanamaz. Otomatik akışta ilk sonuç gerçek SHA ve önceki girdilerle üretilir. Runs ekranında Trial ready olarak gösterilir. İnsanın kendi kararını verdiği adımlar ikinci bir onay istemez.
- Onay kaydı proje, adım kimliği ve davranışı belirleyen ayar özetine bağlıdır. Sağlayıcı, model, görev, ölçüt, kullanılan girdiler, izinler, komut, yol, yayın ve prompt sözleşmesi özete girer. Görünen isim ve sonraki bağlantılar girmez. Aynı ayarın bekleyen diğer sonuçları seçilirse her sonuç kendi SHA ve yetkileriyle ayrı denetlenir. Birinin reddi diğerlerinin sonucunu değiştirmez.
- Onayda AI ve test sonuçları aynen kullanılır. Koşul onaylandığında güncel PR bilgileriyle yeniden değerlendirilir. Ağ erişimli özel komutta önizleme çevrimdışıdır. Onay gerçek komutu başlatır ve yalnız gerçek çalışmanın çıkış kodu yönlendirme yapar. Bildirim önce hedef ve metni gösterir. Slack kanalı onaydan sonra açılır.
- Tutulan bir sonuç için görev tamamlandığından VM rezervasyonu tutulmaz. Değişen commit, kapanan PR veya izleme iptali eski kararı geçersiz kılar. Eski sonuç izin veya alıcı değişimi yüzünden artık kullanılamıyorsa onay isteği reddedilir ve neden run içinde görünür.

## Türler ve yetki

AI Review karar ve bulgu üretir. AI Draft izinli dosyada SHA'ya bağlı değişiklik taslağı üretir. Sadece bu iki tür Agent ister. Read işlemleri PR farkı ve izinli kaynak okuması olarak gösterilir. Write yalnız taslak oluşturur. Komutlar ve yayın ayrı adımlardır. Modelin serbest terminal erişimi yoktur.

| Agentsız tür | Sınır |
|---|---|
| Run command | Yönetici betiği veya yapılandırılmış test. Runner içinde çalışır. Bilinçli 0 ve 10 çıkışları Yes ve No verir. Diğer kodlar teknik hatadır. |
| Human approval | Kararı yetkili kişi verir. Revizyon ve taslak gösterilir, eski onay geçersizdir. |
| Condition | Bir veya daha fazla kuralı PR bilgilerine ve aynı zincirdeki önceki kararlara uygular. Model çağrısı yapmaz. |
| Check | Deployment ve New Relic gibi kontrollerde seçilebilir tipli alanlar vardır. |
| Wait | Kalıcı son tarih veya kontrolün tekrar aralığı. Beklerken runner tutmaz. |
| Notification | İzinli hedefe bildirim. Alıcı, bağlantı, yetki ve tekrar koruması gönderimden önce doğrulanır. |
| Action | Adı ve girdileri belirli işlemler. Örneğin yorum yayınlama veya onaylı taslak PR açma. Keyfi API çağrısı yoktur. |

Etkin AI kapsamı proje, Agent ve adım izinlerinin kesişimidir. Yol kapsamı yalnız daralır. Eksik izin kayıt sırasında neden belirtilerek reddedilir. Motor yürütme anında güncel proje yasaklarını ve iptalleri yeniden denetler. Model talimatı hiçbir zaman erişim vermez. Trial, manuel soru ve kapalı yayın politikası dış yazımı ayrıca engeller. Elle başlatılan gerçek workflow için yetki ve yayın kararı açıkça gösterilir. Taslak son değişiklikten sonra aynı içerikle başarılı bir komut veya test ve yetkili onayı olmadan yayınlanamaz.

## Model ve veri akışı

[P23 abonelik bağlantıları](architecture.tr.md) Connections ekranından yönetilir. Agent tanımı sağlayıcı ve model seçimini taşır. Ortak tanımlara oturum bilgisi girmez. Sağlayıcı değişikliği model değişikliği gibi ilk sonuç denetimini yeniler. Başlamış işler seçtikleri sağlayıcıda kalır. Erişim kaldırılırsa sonraki çağrı durur. Proje Assistant’ı bağlantı açamaz veya hesap değiştiremez.

1. Motor değişmez çıktı biçimini, karar semantiğini ve güven sınırlarını belirler.
2. Agent'ın kalıcı uzmanlığı eklenir.
3. Adım görevi ve ölçütü eklenir.
4. PR verisi ve seçilmiş çıktılar ayrı etiketli güvenilmeyen veri olarak verilir. Önceki model çıktısı talimat sayılmaz.

Girdiler adım kimlikleriyle seçilir. Kaynak aynı akışta önce çalışmış olmalıdır. Gerekli girdinin her giriş yolunda bulunması doğrulanır. Koşullu veri için yokluk açıkça belirtilir. Döngüde aynı zincirin en son tamamlanmış uygun denemesi kullanılır. Komut günlükleri varsayılan kapalıdır. Seçilen her çıktıda sırlar maskelenir, boyut sınırı ve kesilme işareti uygulanır. Taslak, zincirdeki revizyonlu kayıt üzerinden taşınır. Başka projeden, run'dan veya yeni SHA'dan bağlam alınmaz.

## Sürüm ve uygulama sırası

1. P21A. Mevcut Agent enum'u StepKind olur. Agents tablosu kimlik, ad, sürüm ve gövde tutar. Güncelleme beklenen sürümle yapılır. Saved steps mevcut profiles üzerinden çalışır. Ortak tanımda yönlendirme, yayın, bağlama özel girdi kimlikleri ve kimlik bilgileri bulunmaz.
2. P21B. Workflow kaydında seçilen Agent'ın sürümü sunucuda doğrulanır ve içerik kopyası sabitlenir. Ortak Agent veya kayıtlı adımı değiştirince tüm bağlı projeler aynı işlemde güncellenir. Motor her bağlı workflow için yeni sürüm kaydeder. Kullanıcı ayrıca güncelleme yapmaz. Başlamış zincirler ilk sürümle tamamlanır. Kullanımdaki kayıt silinemez. Acil yetki iptali güncel politikayla uygulanır. Mevcut MergeYard kayıtları okunabilir kalır. Eski ürün verisi içeri alınmaz.
3. P21C. Tipli girişler, ortak prompt hazırlayıcı, yetki doğrulaması, deneme kapısı ve AI gerektirmeyen türler. Adım adı, proje, model adı veya örnek sıra üzerinden özel yönlendirme yapılmaz.
4. P21D. Mac ve web ortak akış görünümü, Agents ve Saved steps, görünür sürüm farkı, önizleme ve zincir görünümü. Her dilim aynı mimari Fable oturumunda incelenir. Görsel tasarım aynı tasarım Fable oturumuyla sürdürülür.

## Kabul

- Kullanıcı bir Senior .NET Developer tanımlar. Security Review ve Performance Review aynı uzmanlıkla farklı görevleri ve yalnız okumayı kullanır. Write Unit Tests tests/ içinde, Fix Bugs src/ içinde taslak üretir. Bunlar yalnız test verisidir. İsimleri ve sıraları değişince aynı motor çalışır.
- Agent veya kayıtlı adım güncellemesi tüm bağlı projelerde hemen görünür. Çalışan zincir eski sürümdedir. Yeni işler yeni sürümü kullanır. Eşzamanlı düzenleme çakışması görünür.
- İzin ve yol matrisi, trial ve yayın kapısı, güncel iptal, viewer gizliliği, SHA değişikliği ve doğrulanmamış taslak testleri geçer.
- Yanlış dal girdisi, kesilmiş yanıt, model hatası, önceki çıktıdaki kötü niyetli talimat, büyük ve gizli log, bekleme sırasında yeniden başlatma ve tekrarlanan bildirim sınanır.
- Yalnız deterministik adımlı bir akış sıfır model çağrısıyla çalışır. Aynı düzenleme ve deneme senaryosu Mac kabuğu ile webde doğrulanır.

## P22 · Proje Assistant'ı ve ortak kütüphaneler

Kullanıcı kararıyla Assistant seçili projeyi ve ortak kütüphaneleri yönetir. Assistant'ın kapsamı oturum sahibinin izinleriyle sınırlıdır. Workflow içindeki AI adımlarına Assistant yetkisi verilmez.

| Hedef | İşlem |
|---|---|
| Bağlı proje | Workflow, tetikleyici, adımlar, görevler, yönlendirme, denemeler, proje ayarları, proje runner ayarları ve işler oluşturulabilir veya yönetilebilir. Kod değişikliği mevcut taslak, doğrulama ve onay yolunu izler. |
| Ortak Agents ve Saved steps | Görüntüleme, oluşturma, sürüm kontrollü düzenleme ve kaldırma. Önizleme ortak kapsamı belirtir. Tüm bağlı projeler tek kayıtla güncellenir. Çalışan işler korunur. |
| Diğer projeler ve sunucu | Seçilen projeden başka bir projenin işlerine ve ayarlarına erişim yoktur. Yeni proje ekleme P24 kapsamındaki Workspace seçeneğinden yapılır. Kullanıcı yetkileri, bağlantılar ve gizli değerler doğrudan yönetici kontrolündedir. |

- Panelde bağlı proje daima görünür. Proje değişirse konuşma ve bekleyen öneriler yeni projeye taşınmaz. Proje kimliğini oturumun yetkili isteğinden motor alır. Modelin yanıtı hedef proje veya serbest API adresi belirleyemez.
- P22A. Motor yalnız izin verilen tipli değişiklikleri kabul eder. Yetki, kapsam, nesne kimliği ve sürüm hem öneri hem uygulama anında denetlenir. Sunucudaki işlem doğrulamaları normal arayüzle paylaşılır. Serbest SQL, terminal veya HTTP vekili yoktur.
- P22B. Kullanıcı değişecek alanları ve kapsamı görür. Ortak tanım değişikliği, silme, izin genişletme ve dış etki açık onay gerektirir. Uygulama yalnız önizlenen değişikliği bir kez gerçekleştirir. Çakışmada eski öneri geçersizdir. Kim, hangi projede, hangi ortak sürümü veya proje ayarını değiştirdiği kaydedilir. Sırlar saklanmaz.
- P22C. Aynı yönetici A ve B projelerini yönetebilse bile A Assistant'ı B'yi okuyamaz veya değiştiremez. A'dan ortak Agent ve kayıtlı adım ekleme, düzenleme ve silme sınanır. B'deki bağlı adım da güncellenir. Yerel ayarları, dalları ve çalışan işleri korunur. A Assistant'ı B üzerinde doğrudan işlem yapamaz. Viewer, sahte hedef, yetki iptali, sürüm yarışı, çift onay, prompt enjeksiyonu ve global sunucu eylemleri için negatif testler çalışır. Mac ve webde aynı panel doğrulanır.

### Mesaj sınırı

Bir yönetici Gönder'i seçtiğinde model sağlayıcısı yalnız o mesajı ve sabit işlem tarifini alır. Seçilen adımı, önceki öneriyi ve kayıt sürümlerini sunucu yerelde yorumlar. Proje ve kütüphane kayıtları, önceki mesajlar ve bağlı projelerin adları bu çağrıya eklenmez. Yönetici tam adları kullanır. Sunucu erişim kapsamını belirler, adları kimliklere çevirir ve değişikliği hesaplar. Yönetici etki listesini doğrudan sunucudan görür. Proje ve ortak kayıtların özetleri de yerelde oluşturulur. Sonraki bir adımın onaylanan görev gereği PR verisini model sağlayıcısına göndermesi kendi ayrı kurallarına tabidir.

### Bir öneri üzerinde konuşma

Akış ve adımları Assistant ile düzenlenir. Yönetici bir adım seçerse sunucu bu adımın kimliğini ve kayıtlı workflow sürümünü doğrular. Bir önceki öneri üzerinde çalışmaya yalnız aynı proje ve cihazdan devam edilebilir. Önizleme her zaman son kaydedilen sürümle karşılaştırılır. Kullanıcı tek uygulama ile tüm farkı kaydeder. Öneri görünürken farklı bir tanımı düzenlemek için önce mevcut öneriyi uygulamak veya bırakmak gerekir.

Hatalı yanıtlar ve bilgi soruları taslağı silmez. Aynı projedeki yeni bir öneri öncekinin yerini alır. Öneri ve konuşma son etkinlikten 30 dakika sonra veya servis yeniden başladığında sona erer. Yalnız kütüphane ekranından başlatılan değişiklik onayı 10 dakika geçerlidir. Sohbet metni onay yerine geçmez. Çalışan işlerin ayarları korunur.

## P24 · Doğal sohbet ve esnek workflow

26 Aralık kullanıcı kararıyla öncelik, kişinin hayal ettiği iş akışını konuşarak kurabilmesi. P22 proje sohbetinin ilk kapsamını anlatır. P24 ile uygulamanın diğer ekranları da Assistant üzerinden erişilebilir hale gelir. Mevcut rol sınırları devam eder. Onay, gizli değer girişi ve sağlayıcı hesabına giriş kullanıcıya aittir.

### Taslağı birlikte düzenleme

Bir mesajda birden çok adım eklenebilir, çıkarılabilir, başka bir dala taşınabilir veya mevcut bir hedefe bağlanabilir. Bir düzenlemenin ortasındaki bağlantısız adım sonraki düzenlemede bağlanabilir. Motor yalnız tamamlanan grafı kayda uygun bulursa önizleme sunar. Hatalı bir düzenleme önceki öneriyi ve kayıtlı sürümü korur. Sıradaki değişiklik yalnız son taslağı temel alır.

Kullanıcı Draft ve Saved görünümleri arasında geçiş yapabilir. Taslaktaki bir adım doğrudan seçilip konuşmada değiştirilebilir. Taslak hiçbir run başlatmaz. Kullanıcı değişiklikleri onayladığında bir workflow sürümü kaydedilir. Önceden başlamış zincirler kendi ayarlarıyla biter.

### Koşullar ve tekrarlar

Bir koşul 1–16 kural içerebilir. Tümünün veya herhangi birinin sağlanması seçilir. Kaynak dal, hedef dal, başlık, yazar, etiket ve değişen dosya yolu eşitlik, başlangıç, bitiş veya içerme ile karşılaştırılır. Kuralın sonucu tersine çevrilebilir. Yazar ve etikette harf büyüklüğü önemsizdir. Bir etiket veya dosya eşleşirse kural sağlanır. Adı değişen dosyanın iki yolu da değerlendirilir. Eksik veri, 3.000'den fazla dosya veya okuyamadığımız bir sayfa işlemi durdurur. Bir kural Yes için yeterli olsa bile bütün girdiler doğrulanır.

Önceki karar kuralı aynı sürüm, PR, commit ve zincirde, her giriş yolunda karşılaşılan adımın en son Yes veya No yanıtını okuyabilir. Koşuldan sonra yollar ortak bir adıma tekrar bağlanabilir. İlk kabulde etiket, başlık veya diğer bilgiler aynı SHA üzerinde değişebildiğinden koşul tekrar çalışır. Kendi başına bir etiket değişikliği akış başlatmaz.

Bir adımın deneme sayacı aynı zincirde sıfırlanmaz. İç içe dönen iki yol birbirinin hakkını yenilemez. Normal bağlantılar döngüsüzdür ve bir yayın adımı hiçbir dönüş yolunda bulunamaz. 32 adım ve eski tek dönüşün üç tekrarına denk gelen üst sınır 128 adım çalıştırmasıdır. Motor kayıttan önce normal adım sayısına her dönüşte yeniden ulaşılabilecek adımlar için güvenli bir üst tahmin ekler. Ayrı dalların bütçeleri birlikte sayıldığından bu değer tek yürütmeden uzun olabilir.

### Birden çok merge hedefi

Workflow tek bir açık PR girişine ve sekize kadar farklı merge dalına bağlanabilir. Birden çok hedef aynı adımı paylaşabilir. Harita, açık PR ve her hedef dal için ayrı satır ve çalışma sayısı gösterir. Dallar tam adla eşleşir. Merge yolundan bildirim, yorum yayını ve taslak PR açılamaz.

Farklı bir dal eklemek önceki hedefleri korur. Bir hedefi değiştirmek için aynı öneride eski dalı adıyla kaldırıp yenisini eklemek gerekir. Yönetici kaldırılan dalı onay ekranında görür. Başlamış zincirler ilk sürümleri ve merge commit’leriyle devam eder. Başarısız bir okuma ilgili dalın takip zamanını ilerletmez. Yeni veya yeniden eklenmiş dal açılış anından itibaren izlenir. Kapalı olduğu dönemdeki merge’ler çalıştırılmaz.

Tek hedef eski nesne biçiminde, çoklu hedef liste biçiminde saklanır. Önceki sürümler çoklu hedef ve koşul kurallarını okuyamaz. Güncellemeden önce MergeYard servisini boşaltıp çevrimdışı yedek alın. Önceki sürümü açmak için o sürümün yedeğini ayrı bir boş dizine geri yükleyin.

### Tek mesajdan ayrı onaylar

Bir mesaj, birbirine bağlı ortak tanımlar, workflow değişiklikleri ve proje işlemleri isteyebilir. Yeni bir proje istendiyse önce bu proje onaya sunulur. Sunucu ardından açıkça istenen durdurmayı, ardından Agent ve kayıtlı adım tanımlarını, gereken taslak izinlerini, tek bir bütün olarak workflow'u, kaldırma ve proje işlemlerini, en son izleme veya yayın açılışını hazırlar. Aynı tür içindeki değişikliklerin sırası korunur. Her işlem için ayrı bir önizleme ve tek kullanımlık onay gerekir. Seçili adımın kimliği konuşma boyunca yerelde doğrulanır.

İlk onaydan önce sunucu tüm grupları geçici bir veritabanı işleminde sırayla dener ve geri alır. Böylece son adımı hatalı bir öneri, öncesindeki projeyi veya ortak Agent’ı kaydetmeye kadar gelmez. Yeni model kimliklerinin erişilebilirliği kilit bırakıldıktan sonra denetlenir. Arayüzdeki onay bilgisi sunucunun hazırladığı öneriden gelir.

Asistan her seferinde yalnız bir onay ister. Onaydan sonra sıradaki öneri yeni kayıtlı durum üzerinden hazırlanır. Bunun için ikinci bir model çağrısı yapılmaz. Sıradaki işlemler başlıklarıyla görünür. Kullanıcı bekleyen workflow taslağını değiştirebilir. Kalan önerileri atarsa daha önce onaylanan değişiklikler korunur. Sonraki işlem geçersizse uygulanmayan işlemler adlarıyla belirtilir. Yönetici onayı gerektiren bir eylem konuşma metniyle onaylanamaz.

### Workspace ve seçili proje

Yönetici her ekrandan Assistant’ı açabilir. Paneldeki tek seçici etkin kapsamı gösterir. Workspace ile proje listesi, işler, sorunlar, talepler ve üyeler sorgulanabilir. Proje seçildiğinde sorgular o projenin kayıtlarıyla sınırlanır. Ortak tanımlar, yönetici hesapları, bağlantıların ayarlı olup olmadığı ve sunucu sağlığı iki kapsamdan da görülebilir. Yanıtları motor yerelde oluşturur. Sağlayıcıya yalnız yöneticinin mesajı ve sabit işlem tarifi gider.

Yeni bir proje için Workspace’te GitHub deposunun tam adı veya adresi yazılır. Asistan farklı bir sahip ya da depo adı önerirse sunucu işlemi reddeder. Okuma bağlantısıyla erişim doğrulanamazsa yönetici onaydan önce uyarılır. Proje izleme, yayın ve taslak izinleri kapalı başlar. Aynı mesajdaki sonraki işlemler yeni projeye bağlanır. Sıra yeni projede beklerken ağ kesilirse, yönetici aynı cihazda Workspace’i açarak işe devam edebilir. Süre dolduğunda ya da temel ayarlar değiştiğinde eski öneri uygulanamaz.

### İş ve adım seçimi

Çalıştırma ayrıntılarında **Discuss this run**, seçilen iş için yerel bağlam açar. Asistan durum, PR, kısa SHA, adım ve çalışıyor olduğu sürümle birlikte maskelenmiş sonuç özetini gösterebilir. Seçim, mesaj kutusunun üstünde görünür ve kaldırılabilir. Yalnızca bir iş açmak onu sohbete eklemez.

“Bu işi yeniden dene” ve “bu PR için bir adım dene” gibi isteklerde sunucu hedefi seçili işten çözer. Model çıktısında farklı bir PR veya iş kimliği varsa öneri reddedilir. Yeni bir adım denemesi güncel workflow’u kullanır. Yeniden deneme işin sabitlenmiş sürümünü kullanır. Yönetici iptal veya yeniden denemeyi onaylayana kadar işin durumu değişirse onay geçersiz olur.

**Discuss this step** ile haritadaki adım seçilir. Aynı adım birden çok girişte görünüyorsa panel hangi tetikleyiciden açıldığını gösterir. Ortak bir adımı düzenlemek o adıma gelen bütün yolları etkiler. Tetikleyici, adım ve iş bilgisi modelin isteğine kendiliğinden eklenmez.
