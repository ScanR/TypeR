# Test B/D de TypeR Studio dans Photoshop

La campagne 2 compare les deux messages sur les mêmes boutons et la même image. La variante B pose la question d’un Photoshop conçu pour le lettrage. La variante D propose de quitter Photoshop, rappelle la compatibilité PSD et se termine par le défi d’un chapitre.

## Prévisualisation locale

Le fichier local `.typer-update-test.json` de TypeR accepte `"forceStudioPromo": "B"` ou `"D"` en plus des propriétés habituelles. Cet exemple suppose que le port local est libre.

```json
{
  "enabled": true,
  "releasesUrl": "http://127.0.0.1:17831/releases",
  "currentVersion": "3.1.0",
  "forceStudioPromo": "D"
}
```

Placer ce fichier dans le dossier de stockage UXP ou à la racine de l’extension CEP avant son chargement. Le retirer et recharger l’extension après l’essai pour rétablir les mises à jour ordinaires. Ce mode ignore les critères d’affichage, n’enregistre aucune réponse et n’envoie aucune mesure. Les deux boutons ouvrent leurs véritables destinations.

## Mise en service

1. Dans `TypeR-Studio/stats-worker`, vérifier le collecteur avec `node test-promo.mjs`. Pour le déploiement, appliquer `npx wrangler d1 execute typer-stats --remote --file schema.sql` puis `npx wrangler deploy`. Le collecteur ajoute une route POST dédiée à `/studio-promo`.
2. Distribuer la version de TypeR qui comprend les deux messages. Les anciens panneaux ignorent le bloc `experiment`.
3. Dans `TypeR-Site/public/studio-promo.json`, laisser `studioPromo.id` à 1 et `studioPromo.enabled` à true. Publier le site avec `studioPromo.experiment.enabled` à true et `studioPromo.experiment.id` à 2. Pour suspendre toutes les annonces, passer le commutateur extérieur à false. Désactiver uniquement le test redonne la main à l’annonce classique. Le panneau lit la configuration au démarrage.

Le choix 50/50 et la réponse sont conservés dans le fichier local `storage_studioPromoBD` commun aux profils de l’installation. Une nouvelle campagne doit avoir un nouvel identifiant.

## Quand la présentation apparaît

Au premier lancement, le délai de 30 secondes commence quand l’utilisateur termine ou ferme le tutoriel. Aux lancements suivants, il est de 5 secondes dès l’ouverture du panneau. Si « Nouveautés » s’ouvre automatiquement après une mise à jour, aucune annonce automatique ne s’affiche pendant ce lancement.

Le panneau doit rester visible sans autre fenêtre de TypeR ouverte pendant toute la durée du délai. Masquer le panneau ou ouvrir une fenêtre relance le décompte à zéro au retour. Fermer ou reporter autorise un seul rappel après sept jours. La présentation automatique est désactivée dans Studio, quand Studio est installé ou quand l’utilisateur a coché « Ne plus afficher ».

Sans Studio, le bouton « Découvrir Studio » du bas rouvre la présentation même hors ligne. Sous 400 px, seul le logo reste visible. Le point bleu disparaît au premier clic. L’ouverture manuelle reprend la variante attribuée ou affiche D par défaut. Elle annule l’affichage automatique pour ce lancement. Ses vues et ses clics sont exclus des statistiques et ne changent pas le rappel. Une fois Studio installé, le bouton sert à y ouvrir les pages Photoshop.

## Résultats

Dans `TypeR-Studio/stats-worker`, exécuter `npx wrangler d1 execute typer-stats --remote --file promo-results.sql`. Pour chaque variante, `download_ctr_pct` vaut 100 fois le nombre d’installations ayant cliqué sur le téléchargement divisé par le nombre d’installations exposées. Le rappel ne double pas le dénominateur. Un clic au rappel compte. Les ouvertures en ligne, reports et fermetures restent séparés. Prévoir le délai de rappel dans la lecture des résultats.

Chaque envoi contient la campagne, la variante, un identifiant aléatoire propre à la campagne, le numéro de passage et l’action. La table enregistre aussi la date UTC. Aucun contenu de document ou de profil n’est envoyé. Un clic mesure une intention de télécharger. La fin du téléchargement et l’installation de Studio ne sont pas observées. Les requêtes perdues peuvent sous-estimer les résultats. Après archivage des totaux, les lignes de la campagne peuvent être supprimées de la table `studio_promo`.
