# cloudrot.io: rot-overvågning (test)

Gratis tjek af én side for døde links, certifikat- og domæneudløb, plus en venteliste til daglig overvågning (planlagt pris: $9/md.). Der tages ingen betaling.

- `public/`: siden (ren HTML, CSS og JavaScript)
- `src/worker.js`: scanning og venteliste
- `src/tls.js`: læser certifikatets udløbsdato
- `schema.sql`: databasen
- `test/run.mjs`: test mod et simuleret internet. Kør `npm install` og `node test/run.mjs`

## Se tilmeldinger

Cloudflare → Storage & Databases → D1 → `cloudrot-monitor` → Console:

```sql
select * from waitlist order by created_at desc;
select source, count(*) as tilmeldinger from waitlist group by source;
select * from scans order by day desc;
```

Kanalen kommer fra linket: `cloudrot.io/?ref=reddit` tælles som `reddit`. Annoncer kan bruge `utm_source`.

## Udgiv ændringer

`npx wrangler deploy` (kræver login på Cloudflare).

## Grænser

- 25 links pr. scanning, fordi Cloudflares gratis plan tillader 50 udgående kald ad gangen.
- 6 kald i minuttet pr. besøgende og pr. scannet side (cirkatal).
- Certifikatdatoen kan ikke læses på sider bag Cloudflare eller servere, der kun bruger TLS 1.3.
- Domænedatoen kræver, at registret udstiller RDAP.
