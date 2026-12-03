# Ponte · CRM SDR

Mini CRM per gli SDR: login con email e password, ruoli **super admin**, **admin** e **SDR**, aziende con i loro contatti, chiamate ed esiti, note, task per campagna, obiettivi giornalieri e report. Ogni chiamata, esito, nota e task viene copiato in automatico su **Attio**.

Tecnologia: Node.js + Express + PostgreSQL. Pensato per girare su [Railway](https://railway.com).

---

## 1. Pubblicare su Railway (circa 10 minuti)

1. Vai su [railway.com](https://railway.com) e accedi con **GitHub** (pulsante "Login with GitHub").
2. Clicca **New Project** → **Deploy from GitHub repo** → scegli **sdr-itahub**. Se non compare, clicca "Configure GitHub App" e dai a Railway l'accesso a quel repository.
3. Nel progetto clicca **+ Create** (o **New**) → **Database** → **Add PostgreSQL**. Railway crea il database.
4. Clicca sul servizio **sdr-itahub** → scheda **Variables** → aggiungi:

   | Variabile | Valore |
   |---|---|
   | `DATABASE_URL` | `${{Postgres.DATABASE_URL}}` (scrivilo così: Railway lo collega al database) |
   | `ADMIN_USERNAME` | `erricopaolo78@gmail.com` (l'email del super admin che entra per primo) |
   | `ADMIN_PASSWORD` | una password di almeno 8 caratteri |
   | `ADMIN_NAME` | `Paolo Errico` |
   | `TZ` | `Europe/Rome` |
   | `ATTIO_API_KEY` | la chiave di Attio (vedi punto 2, puoi aggiungerla anche dopo) |

5. Sempre nel servizio, scheda **Settings** → **Networking** → **Generate Domain**. Ottieni un indirizzo tipo `sdr-itahub-production.up.railway.app`.
6. Aspetta che il deploy diventi verde, apri l'indirizzo e accedi con `ADMIN_USERNAME` (la tua email) e `ADMIN_PASSWORD`.

La password presa da `ADMIN_PASSWORD` vale solo al primo accesso: dopo la cambi dal tuo nome in alto a destra, e cambiare la variabile non la modifica più.

### Primo avvio nel CRM

1. **Admin → Importa contatti:** carica l'export Apollo (xls, xlsx o csv). I contatti vengono raggruppati per azienda. Puoi ricaricare altri file in futuro: i doppioni vengono saltati.
2. **Admin → Utenti:** al primo avvio trovi già creati questi utenti, senza password:

   | Email | Ruolo |
   |---|---|
   | erricopaolo78@gmail.com | Super admin (password da `ADMIN_PASSWORD`) |
   | paolo.errico@advision.it | Super admin |
   | alice.migneco@advision.it | Admin |
   | denise.guerrera@positivegroup.com | SDR |
   | filippo.bella@positivegroup.com | SDR |
   | francesca.vertaldi@positivegroup.com | SDR |
   | giorgia.vittorio@positivegroup.com | SDR |
   | gaetano.maira@positivegroup.com | SDR |

   Per ognuno clicca **Link password**: ottieni un link (valido 7 giorni, usabile una volta) da copiare o mandare con "Apri email". La persona apre il link, sceglie la password ed entra. Lo stesso tasto, **Reset password**, serve se qualcuno la dimentica. L'email di accesso è usata anche per assegnare i task su Attio: se in Attio qualcuno usa un'altra email, cambiala da **Modifica**.
3. Imposta gli obiettivi da lunedì a venerdì e le campagne.

### Assegnare le aziende agli SDR

- **All'import (import guidato):** in Admin › Importa contatti scegli il file e premi *Continua*. Vedi l'elenco delle aziende del file, con filtri per regione, nuove/già presenti e ricerca. Selezioni le aziende e le assegni a una persona, oppure le dividi in parti uguali tra più SDR, o scegli la persona riga per riga. Poi premi *Conferma e importa*. Se il file ha una colonna `Assegnato a` con l'email della persona, viene usata come punto di partenza.
- **Dopo:** nella lista Aziende gli admin hanno le caselle di selezione e la barra *Assegna*; nella scheda azienda c'è il campo *Assegnata a*.
- **Lista del giorno:** ogni SDR riceve prima le aziende rimaste dal giorno prima, poi le sue, poi quelle libere. Le aziende di un collega non gli arrivano mai.
- In Stats c'è la tabella *Aziende assegnate* con l'avanzamento per persona.

---

## 2. Collegare Attio

1. In Attio (serve essere admin del workspace) clicca la freccia accanto al nome del workspace → **Workspace settings** → scheda **Developers** → **+ New access token**.
2. Nome: `CRM SDR`. Negli **Scopes** abilita almeno:
   - Records (object records): **Read-write**
   - Object configuration: **Read**
   - Notes: **Read-write**
   - Tasks: **Read-write**
   - User management: **Read**
   - Record permission: **Read**

   Se i nomi sono leggermente diversi, scegli quelli equivalenti; il token si può modificare dopo dal menu ⋯ accanto al token.
3. Copia l'**access token** e incollalo su Railway nella variabile `ATTIO_API_KEY`. Railway riavvia l'app da solo.
4. Nel CRM vai in **Admin → Attio → Prova il collegamento**: deve comparire il nome del workspace.

### Cosa arriva su Attio

| Nel CRM | Su Attio |
|---|---|
| Azienda (la prima volta che viene lavorata) | Record **Company**, trovato per dominio del sito; se non c'è viene creato |
| Contatto (la prima volta che viene lavorato) | Record **Person**, trovato per email; se non c'è viene creato e collegato all'azienda |
| Chiamata con esito, nota sul contatto | **Nota** sulla persona: SDR, data e ora, esito, testo della nota |
| Esito "Da richiamare" | Nota + **Task** "Richiamare …" con scadenza il giorno del richiamo, assegnato all'SDR |
| Feedback azienda, chiamata al centralino | **Nota** sull'azienda |
| Task creato nel CRM | **Task** su Attio, collegato ad azienda e contatto, con campagna e scadenza |
| Task spuntato o riaperto | Task completato o riaperto su Attio |

L'invio avviene in sottofondo entro pochi secondi. Se Attio non risponde, il CRM riprova da solo; gli errori si vedono in **Admin → Attio**, con il tasto "Riprova gli errori". Per mettere in pausa l'invio imposta `ATTIO_SYNC=off`.

---

### Pianificare il lavoro durante l'import

Nella schermata **Importa e assegna** (Admin › Importa contatti), sopra l'elenco delle aziende, scegli **SDR**, **Campagna**, **Giorno dei task** e **Orario** (mattina o pomeriggio). Ogni campo è facoltativo: senza SDR l'azienda resta libera ma tiene campagna e data; il task nasce solo se ci sono SDR e giorno; senza orario finisce in "In giornata", seleziona le aziende e premi **Assegna le selezionate** (oppure dividile in parti uguali tra più SDR). Per ogni azienda assegnata il CRM crea un task "Chiamare <azienda>" per quell'SDR, in quel giorno e in quella fascia, con la campagna. Il task compare nella pagina **Oggi** dell'SDR sotto Mattina o Pomeriggio, e l'azienda entra nella sua lista del giorno solo quando arriva la data scelta. Il task viene copiato anche su Attio, assegnato all'SDR.

## Chiamare in sequenza (scheda task)

In **Oggi** o in **Task** premi **▶ Inizia a chiamare**: si apre la scheda del primo task del giorno (prima quelli in ritardo, poi mattina, in giornata e pomeriggio). Nella scheda vedi l'azienda e i suoi contatti con il tasto per chiamare, scegli l'esito (anche con i tasti 1-7), scrivi la nota e premi **Salva e vai al prossimo**. Le frecce ← → passano da un task all'altro.

Tipi di task: **Richiama**, **Nuova azienda** (nati dall'import), **Nuovo contatto**, **Contatto da sopprimere**, **Non interessato: riprova**.
- *Da richiamare* crea un task Richiama nel giorno scelto.
- *Non interessato* viene ricordato per campagna: il contatto resta richiamabile per le altre campagne, e dalla scheda puoi già programmare il nuovo tentativo (es. Signitic tra 30 giorni).
- *Sopprimi contatto* lo toglie da tutto il lavoro futuro; si può ripristinare dalla scheda contatto.
- *+ Nuovo contatto* aggiunge un contatto all'azienda direttamente dalla scheda.

## Ruoli

- **Super admin:** tutto, compresa la gestione degli altri super admin.
- **Admin:** tutto, più la sezione Admin (utenti, obiettivi, campagne, import, Attio). Non può creare o modificare super admin.
- **SDR:** Oggi, Task, Stats, Aziende, Contatti, Report. Non vede la sezione Admin e non può cambiare obiettivi e campagne.

## Sviluppo in locale

```bash
npm install
DATABASE_URL=postgres://... ADMIN_USERNAME=admin ADMIN_PASSWORD=password123 npm start
```

Apri http://localhost:3000.

## Piano di lavoro del giorno (Oggi)
- "Prepara il mio piano di oggi" crea la lista aziende e trasforma ogni azienda in un task "Chiamare <azienda>" (`pl_<aid>_<yyyymmdd>`, non va ad Attio). Richiami, task degli AE, no show e aziende stanno in un'unica coda a orari: 15 chiamate l'ora (una ogni 4 minuti), 9-13 e 14-18, a partire da adesso.
- I task con un orario restano alla loro ora; gli altri riempiono i posti liberi in quest'ordine: in ritardo, no show, task AE, richiami, aziende con contatti marketing/comunicazione/tech, altre aziende. Quelli del pomeriggio vanno dopo le 14.
- Se il piano ha meno chiamate dei posti fino alle 18, il tasto "Aggiungi N aziende" allarga la lista. "Inizia a chiamare" apre la scheda task nello stesso ordine.
- Ruoli prioritari: dal ruolo del contatto (marketing, comunicazione, tech) il CRM mette un tag colorato e una banda laterale, li mostra per primi nella scheda azienda e nella scheda task, e preferisce le aziende che li hanno quando prepara la lista. In Contatti c'è il filtro "Solo marketing, comunicazione, tech".

## Chiama dal telefono
- Sul computer il tasto 📞 manda il numero al telefono abbinato dello stesso utente: arriva una notifica push "📞 Chiama Nome", toccandola si apre /telefono e parte il compositore (c'è anche un tasto verde grande).
- Abbinamento una volta sola: sul telefono (Chrome Android) aprire /telefono, entrare e premere "Attiva le chiamate dal computer". Istruzioni e QR nel CRM con il tasto 📱 Telefono in alto.
- Senza telefoni abbinati, o se il CRM è aperto da cellulare, il 📞 funziona come un normale link tel:.
- Chiavi VAPID generate al primo avvio e salvate in `meta` (oppure env VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY). Tabelle `push_subs` e `phone_calls`.

## App installabile (PWA)
- Manifest `public/manifest.webmanifest`, icone `icon-192/512.png`, `apple-touch-icon.png`, service worker `public/sw.js` (pagina offline per le navigazioni; API mai in cache).
- Nel CRM il tasto "⬇ App" in alto apre #installa con i passaggi per Mac (Chrome/Edge o Safari › Aggiungi al Dock), Android e iPhone.

## Report per admin
- Pagina Report, periodo a scelta (oggi, 7, 30 giorni o date libere), ogni tabella scaricabile in CSV: chiamate per giorno e per SDR, esiti per giorno, demo prese per giorno, produttività SDR, demo per AE, demo con esito (data demo, data esito, data originale se spostata, SDR con il task per rifissarla).
- Le demo che arrivano da Attio ora tengono la storia degli stati (`storia`, `statoAt`, `meetingPrec`).
