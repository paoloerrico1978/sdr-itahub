# CRM SDR

Mini CRM per gli SDR: login con utente e password, ruoli **admin** e **SDR**, aziende con i loro contatti, chiamate ed esiti, note, task per campagna, obiettivi giornalieri e report. Ogni chiamata, esito, nota e task viene copiato in automatico su **Attio**.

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
   | `ADMIN_USERNAME` | il tuo nome utente, es. `paolo` |
   | `ADMIN_PASSWORD` | una password di almeno 8 caratteri |
   | `ADMIN_NAME` | il nome da mostrare, es. `Paolo` |
   | `TZ` | `Europe/Rome` |
   | `ATTIO_API_KEY` | la chiave di Attio (vedi punto 2, puoi aggiungerla anche dopo) |

5. Sempre nel servizio, scheda **Settings** → **Networking** → **Generate Domain**. Ottieni un indirizzo tipo `sdr-itahub-production.up.railway.app`.
6. Aspetta che il deploy diventi verde, apri l'indirizzo e accedi con `ADMIN_USERNAME` e `ADMIN_PASSWORD`.

L'utente admin viene creato solo al primo avvio. Dopo puoi cambiare la password dal tuo nome in alto a destra.

### Primo avvio nel CRM

1. **Admin → Importa contatti:** carica l'export Apollo (xls, xlsx o csv). I contatti vengono raggruppati per azienda. Puoi ricaricare altri file in futuro: i doppioni vengono saltati.
2. **Admin → Utenti:** crea un utente per ogni SDR (nome, nome utente, password). Nel campo "Email su Attio" metti l'email con cui l'SDR entra in Attio, così i task gli vengono assegnati.
3. Imposta gli obiettivi da lunedì a venerdì e le campagne.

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

## Ruoli

- **Admin:** tutto, più la sezione Admin (utenti, obiettivi, campagne, import, Attio).
- **SDR:** Oggi, Task, Stats, Aziende, Contatti, Report. Non vede la sezione Admin e non può cambiare obiettivi e campagne.

## Sviluppo in locale

```bash
npm install
DATABASE_URL=postgres://... ADMIN_USERNAME=admin ADMIN_PASSWORD=password123 npm start
```

Apri http://localhost:3000.
