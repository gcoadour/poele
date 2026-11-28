# Mon poêle

Une interface web moderne pour piloter un poêle à granulés **Nobis** connecté en Wi-Fi. Elle remplace l'application mobile Nobis-fi.

- **100 % front-end** : pas de serveur. Votre navigateur parle directement au cloud Nobis.
- Connexion avec **votre compte Nobis-fi** (le même e-mail et mot de passe que dans l'application).
- Allumage et extinction, consigne de température (boutons ou molette), niveau de puissance, ventilation (un ou plusieurs ventilateurs, selon ce que le poêle expose), températures de la pièce et des fumées, alarmes en français.
- **Onglet Programmation** : la programmation hebdomadaire intégrée au poêle (plages P1 à P4). Pour chaque plage, on règle l'heure d'allumage, l'heure d'extinction, les jours, la consigne et la puissance. Une vue de la semaine résume le tout. Un interrupteur active ou coupe la programmation, et un bouton met l'horloge du poêle à l'heure.
- Thème clair et sombre automatique. **Responsive, pensé d'abord pour le téléphone** (dès 320 px de large) : sur tablette ou ordinateur, les onglets passent en haut et l'écran s'organise sur deux colonnes. **Installable comme une application** (« Ajouter à l'écran d'accueil »).
- **Mode démo** avec un poêle simulé, pour essayer sans compte.

## Comment ça marche

L'application Nobis-fi s'appuie sur le cloud Micronova « Agua IOT » (`https://nobis.agua-iot.com`, code client `700700`). Ce serveur accepte les requêtes venant de n'importe quel site web (CORS ouvert). Une simple page statique suffit donc.

Le protocole vient de la bibliothèque open source [py-agua-iot](https://github.com/jipem01/py-agua-iot), utilisée par l'intégration Home Assistant [micronova_agua_iot](https://github.com/vincentwolsink/home_assistant_micronova_agua_iot).

```
Navigateur ──HTTPS──▶ nobis.agua-iot.com ──▶ module Wi-Fi du poêle
```

Chaque lecture ou commande passe par le cloud, puis par le poêle. Comptez **2 à 5 secondes** avant que le poêle réponde. L'état se met à jour toutes les 30 secondes quand la page est ouverte.

## Programmation

La programmation est enregistrée **dans le poêle lui-même** (registres `chrono_*` du cloud Agua IOT). Le poêle la suit donc même quand l'application est fermée. Comme dans l'application Nobis-fi :

- les heures se règlent par pas de 10 minutes, et une plage ne peut pas passer minuit ;
- les changements sont d'abord gardés en brouillon. Le bouton **Enregistrer** envoie seulement les valeurs modifiées, en une seule commande quand c'est possible. Ces réglages sont stockés dans la mémoire EEPROM du poêle, dont le nombre d'écritures est limité ;
- le poêle suit **sa propre horloge**. Si elle dérive, l'application l'indique et propose de la remettre à l'heure du téléphone.

## Mettre en ligne (GitHub Pages)

1. Sur GitHub : **Settings → Pages**.
2. Source : *Deploy from a branch*, branche `main`, dossier `/ (root)`.
3. Le site sera disponible sur `https://<utilisateur>.github.io/poele/`.

Tout autre hébergeur de fichiers statiques convient aussi (Netlify, Cloudflare Pages, un NAS…). Il faut du **HTTPS** pour l'installation sur l'écran d'accueil.

## Installer l'application (PWA)

Une fois le site en ligne en HTTPS :

- **Android (Chrome)** et **ordinateur (Chrome, Edge)** : bouton *Installer l'application* en bas de l'écran, ou menu du navigateur → *Installer*.
- **iPhone / iPad (Safari)** : bouton *Partager* → *Sur l'écran d'accueil*.

L'application s'ouvre alors en plein écran, avec sa propre icône. Un appui long sur l'icône (Android) donne un raccourci direct vers la *Programmation*. L'interface fonctionne aussi hors ligne ; seul le pilotage du poêle demande une connexion.

## Lancer en local

```bash
npm start          # http://localhost:8080
# ou : python3 -m http.server 8080
```

Les modules JavaScript ne se chargent pas en ouvrant `index.html` par double-clic. Il faut passer par un petit serveur local comme ci-dessus.

## Tests

```bash
npm test
```

Les tests vérifient les formules de conversion. Ils simulent aussi un cloud Agua IOT pour tester la connexion, la lecture, l'écriture, les limites et la reprise de session.

## Sécurité et vie privée

- Le mot de passe n'est **jamais enregistré**. Il sert une seule fois, pour obtenir un jeton auprès du cloud Nobis.
- Le jeton est conservé dans le navigateur : stockage local si « Rester connecté » est coché, sinon jusqu'à la fermeture de l'onglet. « Se déconnecter » l'efface.
- Aucune donnée ne passe par un autre serveur que `nobis.agua-iot.com`.

## Limites

- API **non officielle**. Nobis ou Micronova peuvent la modifier à tout moment.
- Seul le premier poêle du compte est géré.
- Les fonctions avancées de l'application d'origine (programmation horaire / chronothermostat, ventilation canalisée, mode éco) ne sont pas encore reprises.

## Structure

```
index.html            page unique
style.css             styles (thèmes clair et sombre)
js/app.js             interface : rendu, molette, commandes, rafraîchissement
js/agua.js            client du cloud Agua IOT (connexion, lecture, écriture)
js/formula.js         conversion des valeurs brutes des registres
js/stove.js           traduction des registres en état lisible (statuts, alarmes)
js/demo.js            poêle simulé
sw.js, manifest.webmanifest, icons/, screenshots/   application installable (PWA)
test/                 tests (node --test)
```
