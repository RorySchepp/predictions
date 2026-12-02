/* Predictions: Firebase settings for online play.
   Paste the config object from the Firebase console (Project settings → General → Your apps → Web app) in place
   of null. It must include databaseURL. These values are meant to be public: what protects the data is the
   rules in database.rules.json. With null, the online button stays hidden and the rest of the game works as before. */
'use strict';

const FIREBASE_CONFIG = {
  apiKey: "AIzaSyArgf-nvKE2KvlfHxlzlnx47o17CBvyEUs",
  authDomain: "games-62b25.firebaseapp.com",
  databaseURL: "https://games-62b25-default-rtdb.firebaseio.com",
  projectId: "games-62b25",
  storageBucket: "games-62b25.firebasestorage.app",
  messagingSenderId: "764670332154",
  appId: "1:764670332154:web:020131891d4f348c978d43"
};
