import { initializeApp } from "firebase/app";
import { getAuth } from "firebase/auth";

const firebaseConfig = {
  apiKey: import.meta.env.VITE_FIREBASE_API_KEY || "AIzaSyCl6eEl5pD9uT0BIqiOhADcsZOm99np65A",
  authDomain: import.meta.env.VITE_FIREBASE_AUTH_DOMAIN || "cozy-d714.firebaseapp.com",
  projectId: import.meta.env.VITE_FIREBASE_PROJECT_ID || "cozy-d714",
  storageBucket: import.meta.env.VITE_FIREBASE_STORAGE_BUCKET || "cozy-d714.firebasestorage.app",
  messagingSenderId: import.meta.env.VITE_FIREBASE_MESSAGING_SENDER_ID || "529801246653",
  appId: import.meta.env.VITE_FIREBASE_APP_ID || "1:529801246653:web:6ce6d96c7154e0a9c744d4"
};

export const firebaseApp = initializeApp(firebaseConfig);
export const firebaseAuth = getAuth(firebaseApp);
