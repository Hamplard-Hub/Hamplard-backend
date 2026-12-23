import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { FeeCalculatorService } from './fee-calculator.service';
import { TaxRatesController } from './tax-rates.controller';
import { CheckoutController } from './checkout.controller';
import { CheckoutQuoteService } from './checkout-quote.service';
import { CouponsModule } from '../coupons/coupons.module';
import { ReferralsModule } from '../referrals/referrals.module';
import { StellarModule } from '../../common/stellar/stellar.module';

@Module({
  imports: [ConfigModule, CouponsModule, ReferralsModule, StellarModule],
  controllers: [TaxRatesController, CheckoutController],
  providers: [FeeCalculatorService, CheckoutQuoteService],
  exports: [FeeCalculatorService, CheckoutQuoteService],
})
export class FeeCalculatorModule {}
