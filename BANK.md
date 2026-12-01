# Własny budżet z automatycznym pobieraniem z banku (za darmo)

Aplikacja co 4 godziny pobiera transakcje z Twojego banku (np. Credit Agricole, Revolut, PKO, mBank) i sama je kategoryzuje. Każda osoba ma **własną kopię**. Nikt inny nie widzi Twoich danych, bo są zaszyfrowane Twoim hasłem.

Potrzebujesz: komputera, ~15 minut, konta e-mail.

## 1. Skopiuj aplikację
1. Załóż darmowe konto na **github.com** (jeśli nie masz).
2. Wejdź na https://github.com/HubKot37/budzet i kliknij **Fork** → **Create fork**.
3. W swojej kopii: **Settings → Pages** → Source: *Deploy from a branch*, Branch: **main**, folder **/ (root)** → **Save**.
4. **Actions** → kliknij zielony przycisk *I understand my workflows, go ahead and enable them*.

Twoja aplikacja będzie pod adresem: `https://TWOJA-NAZWA.github.io/budzet/` (nazwa małymi literami). To jest też Twój **adres powrotu**.

## 2. Załóż konto w Enable Banking
1. Wejdź na **enablebanking.com** → załóż konto → Control Panel → **Applications** → dodaj aplikację.
   - Environment: **Production**
   - Redirect URL: Twój adres powrotu z kroku 1
   - zostaw generowanie klucza w przeglądarce
2. Pobierze się plik **.pem** (klucz). Zapamiętaj **Application ID** (długi numer z myślnikami).
3. W tej aplikacji kliknij aktywację przez **połączenie kont** i połącz **wszystkie swoje banki**. Darmowa wersja działa tylko z kontami dodanymi tutaj.

## 3. Wpisz klucze na GitHubie
W swojej kopii: **Settings → Secrets and variables → Actions → New repository secret**. Dodaj trzy:

| Name | Secret |
|---|---|
| `EB_APP_ID` | Application ID |
| `EB_PRIVATE_KEY` | cała zawartość pliku .pem (otwórz Notatnikiem) |
| `BANK_PASSPHRASE` | wymyślone hasło, **zapisz je sobie** |

## 4. Podłącz bank (dla każdego banku osobno)
1. **Actions → Bank → Run workflow**: *Co zrobić* = `link`, *value* = `ca` / `revolut` / nazwa banku → **Run workflow**.
2. Po ~30 s otwórz to uruchomienie, na dole jest **link**. Kliknij, zaloguj się w banku, zatwierdź (zaznacz konto w PLN).
3. Bank wróci do aplikacji i pokaże **kod**. Skopiuj go.
4. **Run workflow** jeszcze raz: *Co zrobić* = `session`, *value* = kod.
5. **Run workflow**: *Co zrobić* = `sync`. Pobierze ostatnie ~90 dni.

## 5. Otwórz aplikację
Wejdź na swój adres z kroku 1 → zakładka **Bank** → wpisz hasło `BANK_PASSPHRASE` → **Połącz**. Na telefonie: *Udostępnij → Do ekranu początkowego*.

## Dobrze wiedzieć
- Co ~180 dni bank prosi o ponowną zgodę: powtórz krok 4. Aplikacja ostrzeże wcześniej.
- Wypłata dzieli się na części tylko w kategorii **Wypłata**. Dopisz nazwę swojego pracodawcy w zakładce **Kategorie → Wypłata**.
- Błąd „Error interacting with ASPSP”: podłącz ten bank jeszcze raz (krok 4).
- Nie znajduje banku? Run workflow z `list` (value: `PL`) pokaże dokładne nazwy.
