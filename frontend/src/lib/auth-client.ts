import {
  GoogleAuthProvider,
  onAuthStateChanged,
  signInWithEmailAndPassword,
  signInWithPopup,
  signOut as firebaseSignOut,
  type User
} from "firebase/auth";
import { useEffect, useState } from "react";
import { firebaseAuth } from "./firebase";

const googleProvider = new GoogleAuthProvider();
googleProvider.setCustomParameters({ prompt: "select_account" });

export function useAuthSession() {
  const [user, setUser] = useState<User | null>(firebaseAuth.currentUser);
  const [isPending, setIsPending] = useState(true);

  useEffect(() => {
    return onAuthStateChanged(firebaseAuth, (nextUser) => {
      setUser(nextUser);
      setIsPending(false);
    });
  }, []);

  return { data: user, isPending };
}

export async function getAuthToken(): Promise<string | null> {
  const user = firebaseAuth.currentUser;
  if (!user) return null;
  return user.getIdToken();
}

export const authClient = {
  useSession: useAuthSession,
  signInWithGoogle: async () => {
    try {
      const result = await signInWithPopup(firebaseAuth, googleProvider);
      return { user: result.user, error: null };
    } catch (error) {
      return {
        user: null,
        error: { message: error instanceof Error ? error.message : "Could not sign in with Google" }
      };
    }
  },
  signInWithEmail: async (email: string, password: string) => {
    try {
      const result = await signInWithEmailAndPassword(firebaseAuth, email, password);
      return { user: result.user, error: null };
    } catch (error) {
      return {
        user: null,
        error: { message: error instanceof Error ? error.message : "Could not sign in" }
      };
    }
  },
  signOut: async () => {
    await firebaseSignOut(firebaseAuth);
  }
};
