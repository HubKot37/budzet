# Automatyczne pobieranie transakcji z banku

Jak to działa: co 4 godziny GitHub Actions (akcja **Bank**) pobiera nowe transakcje przez Enable Banking (oficjalne API PSD2, tylko odczyt) z Credit Agricole i Revoluta. Zapisuje je **zaszyfrowane** w `data/bank.enc.json`. Aplikacja przy każdym otwarciu odszyfrowuje plik Twoim hasłem, dopisuje nowe transakcje i sama je kategoryzuje. Wszystko jest darmowe.

## Jednorazowa konfiguracja (ok. 15 min)

1. **Enable Banking**: załóż konto na https://enablebanking.com/ i wejdź w Control Panel → *Applications* → *Register new application*.
   - Environment: **Production** (darmowy tryb „restricted” dla własnych kont).
   - Redirect URL: `https://hubkot37.github.io/budzet/`
   - Wygeneruj klucz w przeglądarce. Pobierze się plik `.pem` z kluczem prywatnym. Zapisz **Application ID**.
   - W tym samym panelu aktywuj aplikację przez *Link accounts*: połącz swoje konta CA i Revolut (tryb restricted działa tylko dla kont dodanych tutaj).
2. **GitHub**: wejdź w repo → Settings → Secrets and variables → Actions → *New repository secret* i dodaj 3 sekrety:
   - `EB_APP_ID`: Application ID
   - `EB_PRIVATE_KEY`: cała zawartość pliku `.pem`
   - `BANK_PASSPHRASE`: wymyślone, długie hasło (to samo wpiszesz potem w aplikacji)
3. **Podłączenie banku** (osobno dla CA i dla Revoluta): Actions → **Bank** → *Run workflow*:
   - akcja `link`, value `ca` (albo `revolut`; jeśli nie znajdzie, wpisz kraj `LT`)
   - otwórz uruchomienie i kliknij link w podsumowaniu, zaloguj się w banku i zatwierdź
   - bank wróci do aplikacji, a ta pokaże **kod**. Skopiuj go.
   - Run workflow: akcja `session`, value = kod
4. **Aplikacja**: zakładka Import → *Automatycznie z banku* → wpisz `BANK_PASSPHRASE` → *Połącz*.

## Na co uważać
- Zgoda w banku wygasa po maks. 180 dniach. Aplikacja ostrzeże tydzień wcześniej. Wtedy powtórz krok 3.
- Transakcje pobierają się od dnia podłączenia, żeby nie zdublować starych importów CSV.
- Pobierane są tylko zaksięgowane transakcje w PLN.
- Ręcznie: Actions → Bank → Run workflow → `sync`.
