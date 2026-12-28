/**
 * How many cells tmux gives a character from U+00A0, as it answers with
 * utf8proc 2.12.0 (Unicode 18) and its own exceptions (`utf8.c`, 3.7c and 3.8a).
 * Everything not listed takes one cell. This is only the first guess: the server
 * that owns the pane is asked, see `tmux-cell-widths.ts`.
 *
 * Made from utf8proc's data (MIT licence), which comes from the Unicode Character
 * Database (Unicode License v3). Full texts: THIRD_PARTY_NOTICES.txt.
 *
 * Each entry is hexadecimal: the distance from the end of the entry before it,
 * and after a `+` how many more code points follow.
 */
export const ZERO_CELLS =
  "300+6f 114+6 108+2c 2 2+1 2+1 2+2 37+5 b+a 2 2f+14 11 66+7 2+5 3+1 2+3 22 2 1f+1a 5c+a " +
  "3b+8 a 19+3 2+8 2+2 2+4 2c+2 35+1 6+8 2b+39 37+2 2+11 2+6 b+1 1e+2 39 2+6 3+1 3+2 a b+1 " +
  "1b 3+2 39 2+4 5+1 3+2 4 1f+1 4 c+2 39 2+7 2+2 2+2 15+1 17+5 2+2 39 2+6 3+1 3+2 6+4 b+1 " +
  "1f 3c+4 4+2 2+3 a 29+4 38 2+6 2+2 2+3 8+1 c+1 1e+2 39 2+6 2+2 2+3 8+1 c+1 10 d+3 38+1 " +
  "2+6 2+2 2+3 a b+1 1e+2 47 5+5 2 2+7 13+1 3e 3+6 d+7 63 3+8 c+6 4a+1 1c 2 2 5+1 32+13 2+1 " +
  "6+a 2+23 a 65+13 18+3 5+2 2+2 3+6 4+3 e+b 2 b+3 2c0+2 3b3+3 1d+2 1e+1 1f+1 41+1f a 2e+4 " +
  "76+1 23 77+b 5+b dc+4 3a+9 2+1c 3 31+40 10+4 30+10 27+8 d+2 1f+c 39+d 31+13 99+2 2+14 5 " +
  "7 3+2 c7+3f 20c+4 19+6 32+4 2+9 61+20 bff+2 8e 61+1f 22b+3 6c+1 75d5+3 2+9 21+1 51+1 111 " +
  "4 5 18+4 5 54+1 33+11 1b+11 e 27+7 1a+c 2d+3 30+d 25 44+d d 9+1 2e+2 33 2+2 3+1 6+1 2 " +
  "2a+4 6+1 ed+7 2+1 4f31 2e2+f 11+f d0 fa+2 202 e3 96+4 687+2 2+1 6+3 29+2 5 a6+1 23e+3 " +
  "42+4 13e+1 1f+4 21+f 47+a 32+3 7b+2 36+e 2a 3+1 b+3 2e+a 3 5 b 33+2 25+d 11+1 2d d+2 " +
  "31+d 9+3 2+1 5d+b 7 3 9e+b 16+3 38+1 2+6 3+1 3+2 a b+1 3+6 4+4 44+8 2 3 2+3 2+4 2 f+1 " +
  "53+11 18 52+13 ec+6 3+8 1c+1 53+10 6b+c 66+e 101+e f6+5 2+1 3+3 2 2+1 8e+6 3+6 4 1d+9 " +
  "29+6 2+3 9 a+a 2f+f c7+7 c8+7 2+7 53+15 2+d 7b+5 4 2+1 2+6 2 43+4 2+1 2+4 59 103+3 a+1 2 " +
  "31+6 4+4 18 14d6+10 7+e 2cc9+11 9c1+4 3c+6 419 2+36 8+3 52 4cb9+1 2+3 125d+2d 3+16 1e1+1 " +
  "3d+4 4+15 3+6 1f+3 95+2 c+2 9+1 3 21+1 77f+36 5+31 9 f 17+4 2+e 551+6 2+10 3+6 2+1 2+4 " +
  "65 a1+6 178 3e+3 1fd+3 ff+1 f4 3 8+1 6 1db+6 6e+6 c16b7 1f+5f 81+ef";

export const TWO_CELLS =
  "1100+5f 11bb+1 e+1 bf+3 4 3 20a+1 16+1 8 13+7 11+b 2c b+5 4 e 9+1 12+1 6+1 9 6 16 8+1 2 " +
  "4+1 3 8 5+3 1b 24 2 5+2 2 3e+2 19 f 35c+1 34 5 32b+19 2+58 d+d5 1b+39 5+10 3+55 5+64 " +
  "6+2a 2+5d 2+55 a+2f 2+27 9+723c 4+36 49a+1c 284+2ba3 215d+16d 3+69 337+9 17+22 2+12 2+3 " +
  "96+5f 80+6 6ffa+3 d+6 a+1cda 25+21 60+72 e+391 f+32 1e1e+3 2+6 2+1 2+128 a 1e+2 3 f+4 " +
  "8+18b 2005+56 a+16 1c8e cb bf 3+9 14 52+2 e+2b 5+8 8+1 f+5 9b+20 d+8 2+45 2+15 d+2c 3+4 " +
  "d+10 4 4+46 2 2+ba 3+3e e+3 2+17 d+1 5 16 5+1 e 57+54 31+45 7 4+2 3+4 3+3 c+1 8+8 de 6+b " +
  "5 11c+2e 2+9 2+b8 71+c 4+46 2 4+11 2+c 4+b 506+a6df 21+111e 2+168d 3+1d30 10+26d 9a3+21d " +
  "5e3+134a 6+2129 9b87+2c3f";
